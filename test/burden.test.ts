// 手間と疲れ。数える所は台本の記録で、見比べる所は決まった返事をする AI で、聞き方・入れ替え・根拠の無い理由の扱いを確かめる。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { burdenLines, countBurden, dueOf, readWork, summarizeBurden, type BurdenOf, type Work } from "../src/core/burden.ts";
import { compareBurden, dayOf, dayText, givenText } from "../src/core/burden-compare.ts";
import { compareRuns } from "../src/compare.ts";
import { compareStores } from "../src/core/compare.ts";
import { zeroUsage, type LlmProvider } from "../src/core/llm.ts";
import { MemoryEnvironment } from "../src/core/memory-env.ts";
import { createParts } from "../src/core/parts.ts";
import { runWorld } from "../src/core/run.ts";
import { parseClock } from "../src/core/schema.ts";
import { MemoryStore, subStore, writeJson, type RecordStore } from "../src/core/store.ts";
import { buildWorkTrace } from "../src/core/trace.ts";
import { parseScenario, parseWorld } from "../src/core/validate.ts";
import { office, type OfficePerson } from "../src/embed/office.ts";
import { fsStore } from "../src/store-fs.ts";

const parts = createParts();
const STAFF: OfficePerson = { id: "staff", name: "担当者", role: "総務", goal: "依頼に応える" };
const world = parseWorld(office({ name: "office", people: [STAFF] }), parts);
const FILLER = "備品の置き場と使い方をまとめ、足りない物を書き出す。";

/** 届く依頼。chars はでき上がりの長さ（無ければ、短い返事だけ）。file は作る文書の名前（無ければ件名）。reads は先に読む資料、tell は先に担当者が受け取る、ほかの人からの連絡。 */
interface Job { at: string; subject: string; body?: string; chars?: number; rewrites?: number; file?: string; reads?: string[]; tell?: { from: string; body: string } }
/** 職場に置いてある物。files は共有フォルダーの名前 → 中身。 */
interface Place { world?: typeof world; files?: Record<string, string> }
const shared = (name: string) => `/mnt/shared/${name}`;

/** 届いた順に片付ける台本を 1 回流す。k は、書く長さに掛ける AI のばらつき。 */
async function trial(jobs: Job[], k = 1, store: RecordStore = new MemoryStore(), upTo = jobs.length, place: Place = {}): Promise<Work> {
  const { world: here = world, files = {} } = place;
  const events = jobs.map((j, i) => ({ id: `e${i}`, type: "external", at: j.at, action: { kind: "mail", from: "desk@example.test", to: ["staff@example.test"], subject: j.subject, body: j.body ?? `${j.subject}をお願いします。` } }));
  const steps = jobs.slice(0, upTo).flatMap((j) => [
    { at: j.at, action: { type: "read_mail", id: j.subject, text: j.body } },
    ...(j.reads ?? []).map((name) => ({ action: { type: "read_file", path: shared(name) } })),
    ...(j.tell ? [{ action: { type: "send_mail", to: [`${j.tell.from}@example.test`], subject: `確認: ${j.subject}`, body: "決まりを教えてください。" } }, { action: { type: "wait", minutes: 5 } }, { action: { type: "read_mail", id: `Re: 確認: ${j.subject}` } }] : []),
    ...(j.chars
      ? Array.from({ length: j.rewrites ?? 1 }, (_, n) => ({ action: { type: "write_file", path: shared(`${j.file ?? j.subject}.txt`), content: `${n}版 ${FILLER.repeat(Math.ceil((j.chars! * k) / FILLER.length))}` } }))
      : [{ action: { type: "send_mail", to: ["desk@example.test"], subject: `Re: ${j.subject}`, body: "倉庫の棚の右下にあります。" } }]),
  ] as { at?: string; action: object }[]);
  const [opened, answered] = [new Set<string>(), new Set<string>()];
  const said = (action: object) => ({ text: JSON.stringify({ thought: "", action }), costUsd: 0, wallMs: 0, usage: zeroUsage() });
  const scenario = parseScenario({ name: "requests", start: jobs[0].at < "09:00" ? jobs[0].at : "09:00", stop: { at: "23:50" }, events }, here, parts);
  const env = new MemoryEnvironment(here, { files: Object.fromEntries(Object.entries(files).map(([name, text]) => [shared(name), text])) });
  // 次の連絡がまだ届いていなければ待つ
  const llm: LlmProvider = {
    name: "in-order",
    async complete({ prompt, actorId }) {
      const now = /(\d{2}:\d{2})/.exec(prompt.slice(prompt.indexOf("## いまの時刻")))![1];
      if (actorId !== "staff") {
        // 聞かれた人は、連絡を開いてから、自分の決まりを返す
        const ask = env.inbox.find((m) => m.to.includes(`${actorId}@example.test`) && !answered.has(m.id));
        const told = ask && jobs.find((j) => ask.subject === `確認: ${j.subject}`)!.tell!.body;
        const reply = !ask ? { type: "wait", minutes: 1 } : opened.has(ask.id) ? { type: "send_mail", to: [ask.from], subject: `Re: ${ask.subject}`, body: told } : { type: "read_mail", id: ask.id };
        if (ask) (opened.has(ask.id) ? answered : opened).add(ask.id);
        return said(reply);
      }
      const find = (x: { id?: string; text?: string }) => env.inbox.find((m) => m.subject === x.id && m.text.includes(x.text ?? ""));
      const later = (x: (typeof steps)[number]) => (x.at ?? "") > now || ("id" in x.action && !find(x.action as Parameters<typeof find>[0]));
      const next = !steps.length ? { type: "finish" } : later(steps[0]) ? { type: "wait", minutes: 60 } : steps.shift()!.action as { type: string; id?: string; text?: string };
      const action = "id" in next ? { type: next.type, id: find(next)!.id } : next;
      return said(action);
    },
  };
  await runWorld({ world: here, scenario, env, store, llm, runId: "r" });
  return readWork(store);
}
const NOISE = [0.8, 0.9, 1, 1.15, 1.3];
const side = (jobs: Job[], noise = NOISE, place?: Place) => Promise.all(noise.map((k) => trial(jobs, k, undefined, undefined, place)));

const DAY: Job[] = [
  { at: "09:00", subject: "備品の一覧", chars: 1500 },
  { at: "10:00", subject: "購入の申請書", chars: 1500 },
  { at: "11:00", subject: "会議室の案内", chars: 1500 },
];

const CHANGE: Job = { at: "11:30", subject: "決まりの変更", body: "置き場の決まりが変わりました。備品の一覧を書き直してください。", chars: 1200 };
const QUOTE = "備品の一覧を書き直してください。";

/** 決まった返事をする AI。pick は、見せた文から答えを選ぶ。 */
function judge(pick: (prompt: string, n: number) => { heavier: string; quotes?: string[]; counts?: string[] }) {
  const asked: string[] = [];
  const llm: LlmProvider = {
    name: "fixed",
    async complete({ prompt }) {
      const { heavier, quotes = [QUOTE], counts = ["書く時間"] } = pick(prompt, asked.push(prompt));
      return { text: JSON.stringify({ heavier, reasons: [{ title: "一覧の書き直し", text: "重い方は一覧を書き直す。軽い方には無い。", quotes, counts }] }), costUsd: 0.01, wallMs: 0, usage: zeroUsage() };
    },
  };
  return { ai: { llm, model: "fixed" }, asked };
}
/** 書き直しの依頼がある方を重いと言う。 */
const second = (prompt: string) => ({ heavier: prompt.indexOf(QUOTE) < prompt.indexOf("# 職場 2") ? "1" : "2" });

test("渡された物が同じなら、AI の書く長さがばらついても、聞かずに差が無いと言う", async () => {
  const { ai, asked } = judge(() => ({ heavier: "1" }));
  const r = await compareBurden(await side(DAY), await side(DAY, [1.4, 0.7]), ai);
  assert.deepEqual([r.verdict, r.asked, asked.length], ["same", null, 0]);
  assert.ok(r.rows.length && r.rows.every((x) => x.a === x.b && x.share === undefined));
});

test("並べ方を入れ替えて 1 回ずつ聞き、同じ側を言えば、理由を A・B の名前で返す", async () => {
  const { ai, asked } = judge(second);
  const [plain, more] = [await side(DAY), await side([...DAY, CHANGE])];
  const r = await compareBurden(plain, more, ai);
  assert.deepEqual([r.verdict, asked.length, r.asked!.calls, r.asked!.votes], ["b", 2, 2, { a: 0, b: 2, same: 0 }]);
  assert.equal(r.reasons[0].text, "B は一覧を書き直す。 A には無い。");
  assert.deepEqual(r.reasons[0].quotes, [QUOTE]);
  // 影響の割合は、理由に挙がった量にだけ付く
  assert.deepEqual(r.rows.filter((x) => x.share).map((x) => [x.of, x.share]), [["type", 1]]);
  assert.equal((await compareBurden(more, plain, judge(second).ai)).verdict, "a");
});

test("先に見せた方をいつも重いと言う答えは採らない", async () => {
  const { ai, asked } = judge(() => ({ heavier: "1" }));
  const r = await compareBurden(await side(DAY), await side([...DAY, CHANGE]), ai);
  assert.deepEqual([r.verdict, asked.length, r.reasons.length], ["unclear", 6, 0]);
});

test("1 回目が割れても、聞き足してどちらの並べ方でも多ければ採る", async () => {
  const { ai, asked } = judge((prompt, n) => (n === 1 ? { heavier: "same" } : second(prompt)));
  const r = await compareBurden(await side(DAY), await side([...DAY, CHANGE]), ai);
  assert.deepEqual([r.verdict, asked.length, r.asked!.votes], ["b", 6, { a: 0, b: 5, same: 1 }]);
});

test("違いがあっても負担が変わらないと言えば、差が無い", async () => {
  const r = await compareBurden(await side(DAY), await side([...DAY, CHANGE]), judge(() => ({ heavier: "same" })).ai);
  assert.deepEqual([r.verdict, r.rows.some((x) => x.share !== undefined)], ["same", false]);
});

test("渡した中身を引いていない理由は捨て、理由が残らなければ聞き直す", async () => {
  const { ai, asked } = judge((prompt, n) => ({ ...second(prompt), quotes: n === 1 ? ["どこにも無い文"] : [QUOTE] }));
  const r = await compareBurden(await side(DAY), await side([...DAY, CHANGE]), ai);
  assert.deepEqual([r.verdict, asked.length, r.asked!.calls], ["b", 3, 3]);
  await assert.rejects(compareBurden(await side(DAY), await side([...DAY, CHANGE]), judge(() => ({ heavier: "1", quotes: ["どこにも無い文"] })).ai), /使える返事がありません/);
});

test("AI を使わない指定では、数だけを出して、重さは言わない", async () => {
  const r = await compareBurden(await side(DAY), await side([...DAY, CHANGE]), null);
  assert.deepEqual([r.verdict, r.asked, r.reasons], ["unchecked", null, []]);
  assert.ok(r.b.total > r.a.total);
});

test("片方の回だけで開いた資料も、もう片方のフォルダーの一覧にあれば、両方に置いてあったとみなす", async () => {
  const files = { "棚の控え.txt": "棚は 3 段。上の段に紙を置く。" };
  const read = await trial([{ ...DAY[0], reads: ["棚の控え.txt"] }], 1, undefined, undefined, { files });
  const plain = await trial([DAY[0]], 1, undefined, undefined, { files });
  assert.notEqual(givenText([read], [plain]), givenText([plain], [read]));
  const listed = { ...plain, listings: [{ dir: "/mnt/shared", text: "棚の控え.txt" }] };
  assert.equal(givenText([read], [listed]), givenText([listed], [read]));
});

test("途中でやめた回は、1 日の並びにも数えた量にも使わない", async () => {
  const [all, stopped] = [await trial(DAY), await trial(DAY, 1, undefined, 1)];
  assert.equal(dayText(dayOf([stopped, all, stopped])), dayText(dayOf([all])));
  assert.deepEqual(countBurden([stopped, all, stopped]), countBurden([all]));
  assert.match(dayText(dayOf([all])), /- 09:00 「備品の一覧」の連絡が届く\n- 09:00–09:\d\d 「備品の一覧」に取りかかる（\d+ 分、読む \d+ 字、書く \d+ 字.*\n- 09:\d\d–10:00 手が空く/);
});

test("遅い時刻・休みの無さ・途中の連絡・締め切りは、疲れを増やす量として数える", async () => {
  const load = async (jobs: Job[], of: BurdenOf) => countBurden([await trial(jobs)]).find((x) => x.of === of)!;
  const at = (times: string[], jobs = DAY) => jobs.map((j, i) => ({ ...j, at: times[i] }));
  assert.equal((await load(DAY, "late")).value, 0);
  const night = at(["18:00", "19:00", "20:00"]);
  assert.ok((await load(night, "late")).value > 60);
  const s = summarizeBurden([await trial(night)]);
  assert.ok(burdenLines(s).some((x) => x.endsWith(`18 時より後 ${s.late} 分`)) && s.late > 60);
  assert.ok((await load(at(["09:00", "09:10", "09:20"]), "stretch")).load > (await load(at(["09:00", "10:30", "12:00"]), "stretch")).load);
  const long: Job = { at: "09:00", subject: "備品の一覧", chars: 4000 };
  const ask = (time: string, n: number): Job => ({ at: time, subject: `置き場の問い合わせ ${n}` });
  assert.ok((await load([long, ...[1, 2, 3, 4].map((n) => ask(`09:${n}0`, n))], "interrupt")).value >= 3);
  const due = DAY.map((j) => ({ ...j, at: "09:00", body: `${j.subject}を今日の 11:30 までにお願いします。` }));
  assert.ok((await load(due, "due")).load > 0 && (await load(DAY, "due")).load === 0);
});

/** 5 回流して、課題の無い分析を付けた Run。 */
async function run(store: RecordStore, jobs: Job[]) {
  for (const [i, k] of NOISE.entries()) await trial(jobs, k, subStore(store, `trial-0${i + 1}`));
  writeJson(store, "analysis.json", { aggregate: { run_id: store.label, scenario: "requests", n: 5, completed: 5, completion_rate: 1, completion_min_median: 10, app_error_rate: 0, outside_target_rate: 0, retries_total: 0, goals: [] }, clusters: [] });
  return store;
}

test("比較の結果に、課題の分類とは別に、手間と疲れを理由と出どころつきで出す", async () => {
  const out = new MemoryStore("out");
  const r = await compareStores(await run(new MemoryStore("before"), DAY), await run(new MemoryStore("after"), [...DAY, CHANGE]), { llm: () => judge(second).ai.llm, model: "fixed", out: () => out });
  const m = r.metrics.find((x) => x.name === "burden")!;
  assert.equal(m.verdict, "worse");
  assert.equal(r.burden!.verdict, "b");
  assert.equal(r.decision.result, "check");
  const text = out.readText("compare.md")!;
  assert.match(text, /## 手間と疲れ\n\n\*\*B の方が重い。\*\*\n\n- \*\*一覧の書き直し\*\*: B は一覧を書き直す。/);
  assert.match(text, /見比べた AI: fixed、2 回、\$0.02（A が重い 0、B が重い 2、同じ 0）/);
  assert.match(text, /続けて働いた長さ: 最大で 9% 増える（7.1%〜10.8%。\[出どころ\]\(https:/);
});

test("手間と疲れだけを別の AI に聞き、どちらの AI も使い終わったら閉じる", async () => {
  const closed: string[] = [];
  const [other, weigher] = ["other", "weigher"].map((name) => { const { ai, asked } = judge(second); return { asked, llm: { ...ai.llm, name, dispose: () => void closed.push(name) } }; });
  const r = await compareStores(await run(new MemoryStore("before"), DAY), await run(new MemoryStore("after"), [...DAY, CHANGE]), { llm: () => other.llm, model: "plain", burden: { llm: () => weigher.llm, model: "strong" }, out: () => new MemoryStore("out") });
  assert.deepEqual([r.burden!.asked!.model, r.burden!.asked!.provider, weigher.asked.length, other.asked.length], ["strong", "weigher", 2, 0]);
  assert.deepEqual(closed, ["other", "weigher"]);
});

test("手間と疲れは、モデルの指定が無ければ強いモデルに、あればそのモデルに聞く", async (t) => {
  const [dir, set] = [fs.mkdtempSync(path.join(os.tmpdir(), "ws-burden-")), process.env.WORLDSIM_JUDGE_MODEL];
  const env = (value?: string) => { if (value === undefined) delete process.env.WORLDSIM_JUDGE_MODEL; else process.env.WORLDSIM_JUDGE_MODEL = value; };
  t.after(() => { env(set); fs.rmSync(dir, { recursive: true, force: true }); });
  const [a, b] = [path.join(dir, "before"), path.join(dir, "after")];
  await run(fsStore(a), DAY);
  await run(fsStore(b), [...DAY, CHANGE]);
  const model = async (o: { model?: string } = {}) => (await compareRuns(a, b, { llm: judge(second).ai.llm, outDir: path.join(dir, "out"), ...o })).burden!.asked!.model;
  env();
  assert.equal(await model(), "opus");
  assert.equal(await model({ model: "haiku" }), "haiku");
  env("sonnet");
  assert.equal(await model(), "sonnet");
});

test("用件ごとの手間を足し上げる", async () => {
  const s = summarizeBurden([await trial([DAY[0], { at: "09:05", subject: "置き場の問い合わせ" }])]);
  assert.deepEqual(s.cases.map((c) => c.title), ["備品の一覧", "置き場の問い合わせ"]);
  const [list, ask] = s.cases;
  assert.ok(list.typed_chars >= 1500 && list.minutes > 25, `${list.typed_chars} 字 ${list.minutes} 分`);
  assert.ok(ask.typed_chars > 5 && ask.minutes < 3, `${ask.typed_chars} 字 ${ask.minutes} 分`);
  assert.equal(list.interruptions, 1);
  assert.ok(s.total > s.worked);
});

test("前の用件の文書に手を入れたら、その用件に戻ったと数える", async () => {
  const store = new MemoryStore();
  await trial([DAY[0], { at: "09:40", subject: "置き場の問い合わせ" }, { at: "09:50", subject: "お知らせ", body: "棚が届きました。", chars: 300, file: "備品の一覧" }], 1, store);
  const { cases, segments } = buildWorkTrace(store);
  const of = (title: string) => segments.find((x) => x.case === cases.find((c) => c.title === title)!.key)!;
  assert.deepEqual([of("備品の一覧").demand.returns, of("備品の一覧").spans.length], [1, 2]);
  assert.equal(of("置き場の問い合わせ").demand.returns, 0);
  assert.equal(of("お知らせ").demand.pace.typed_chars, 0);
});

test("締め切りは、その日の時刻だけを取る", () => {
  const nine = parseClock("09:00");
  assert.equal(dueOf("本日 15:00 までにお願いします", nine), parseClock("15:00"));
  assert.equal(dueOf("午後 3 時半までに提出", nine), parseClock("15:30"));
  assert.equal(dueOf("締め切りは 11 時です", nine), parseClock("11:00"));
  assert.equal(dueOf("Please reply by 3 pm", nine), parseClock("15:00"));
  assert.equal(dueOf("明日の 15:00 までに", nine), undefined);
  assert.equal(dueOf("11 月 4 日の正午までなら無料", nine), undefined);
  assert.equal(dueOf("会議は 15:00 からです", nine), undefined);
  assert.equal(dueOf("受付は 10 時から 17 時までです", nine), undefined);
});
