// 手間と疲れ。同じ仕事で負担だけが違う 2 つの職場を見分け、AI の書きぶりの差と、同じ職場どうしでは差を出さないことを確かめる。
import assert from "node:assert/strict";
import test from "node:test";
import { compareBurden, dueOf, readWork, summarizeBurden, type Work } from "../src/core/burden.ts";
import { compareStores } from "../src/core/compare.ts";
import type { LlmProvider } from "../src/core/llm.ts";
import { MemoryEnvironment } from "../src/core/memory-env.ts";
import { createParts } from "../src/core/parts.ts";
import { runWorld } from "../src/core/run.ts";
import { parseClock } from "../src/core/schema.ts";
import { MemoryStore, subStore, writeJson, type RecordStore } from "../src/core/store.ts";
import { buildWorkTrace } from "../src/core/trace.ts";
import { parseScenario, parseWorld } from "../src/core/validate.ts";
import { office } from "../src/embed/office.ts";

const parts = createParts();
const world = parseWorld(office({ name: "office", people: [{ id: "staff", name: "担当者", role: "総務", goal: "依頼に応える" }] }), parts);
const FILLER = "備品の置き場と使い方をまとめ、足りない物を書き出す。";

/** 届く依頼。chars はでき上がりの長さ（無ければ、短い返事だけ）。file は作る文書の名前（無ければ件名）。 */
interface Job { at: string; subject: string; body?: string; chars?: number; rewrites?: number; file?: string }

/** 届いた順に片付ける台本を 1 回流す。k は、書く長さに掛ける AI のばらつき。 */
async function trial(jobs: Job[], k = 1, store: RecordStore = new MemoryStore(), upTo = jobs.length): Promise<Work> {
  const events = jobs.map((j, i) => ({ id: `e${i}`, type: "external", at: j.at, action: { kind: "mail", from: "desk@example.test", to: ["staff@example.test"], subject: j.subject, body: j.body ?? `${j.subject}をお願いします。` } }));
  const steps = jobs.slice(0, upTo).flatMap((j) => [
    { at: j.at, action: { type: "read_mail", id: j.subject } },
    ...(j.chars
      ? Array.from({ length: j.rewrites ?? 1 }, (_, n) => ({ action: { type: "write_file", path: `/mnt/shared/${j.file ?? j.subject}.txt`, content: `${n}版 ${FILLER.repeat(Math.ceil((j.chars! * k) / FILLER.length))}` } }))
      : [{ action: { type: "send_mail", to: ["desk@example.test"], subject: `Re: ${j.subject}`, body: "倉庫の棚の右下にあります。" } }]),
  ] as { at?: string; action: object }[]);
  const scenario = parseScenario({ name: "requests", start: jobs[0].at < "09:00" ? jobs[0].at : "09:00", stop: { at: "23:50" }, events }, world, parts);
  const env = new MemoryEnvironment(world);
  // 次の連絡がまだ届いていなければ待つ
  const llm: LlmProvider = {
    name: "in-order",
    async complete({ prompt }) {
      const now = /(\d{2}:\d{2})/.exec(prompt.slice(prompt.indexOf("## いまの時刻")))![1];
      const next = !steps.length ? { type: "finish" } : (steps[0].at ?? "") > now ? { type: "wait", minutes: 60 } : steps.shift()!.action as { type: string; id?: string };
      const action = "id" in next ? { ...next, id: (await env.mails()).find((m) => m.subject === next.id)!.id } : next;
      return { text: JSON.stringify({ thought: "", action }), costUsd: 0, wallMs: 0, usage: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 } };
    },
  };
  await runWorld({ world, scenario, env, store, llm, runId: "r" });
  return readWork(store);
}
const NOISE = [0.8, 0.9, 1, 1.15, 1.3];
const side = (jobs: Job[], noise = NOISE) => Promise.all(noise.map((k) => trial(jobs, k)));

const DAY: Job[] = [
  { at: "09:00", subject: "備品の一覧", chars: 1500 },
  { at: "10:00", subject: "購入の申請書", chars: 1500 },
  { at: "11:00", subject: "会議室の案内", chars: 1500 },
];

test("同じ職場どうしは、AI の書く長さがばらついても差を出さない", async () => {
  const r = compareBurden(await side(DAY), await side(DAY, [1.4, 1.2, 1.1, 0.95, 0.85]));
  assert.equal(r.verdict, "same");
  // 流した回数が足りなければ、差が無いとも言わない
  assert.equal(compareBurden(await side(DAY, [1, 1]), await side(DAY, [1, 1])).verdict, "unclear");
});

test("片側の AI だけが同じ文書を書き直しても、人の手間の差にしない", async () => {
  const again = DAY.map((j) => ({ ...j, rewrites: 2 }));
  const r = compareBurden(await side(DAY), await side(again));
  assert.ok(r.verdict === "same" || r.verdict === "unclear", r.verdict);
});

test("仕事が増えた方を重いと言い、何が増えたかを理由にする", async () => {
  const r = compareBurden(await side(DAY), await side([...DAY, { at: "11:30", subject: "決まりの変更", chars: 1200 }]));
  assert.equal(r.verdict, "b");
  assert.equal(r.reasons[0].kind, "amount");
  assert.match(r.reasons[0].text, /「決まりの変更」の仕事が B だけにあり/);
  assert.ok(r.reasons[0].minutes > 10);
});

test("後から来た依頼による作り直しは、元の依頼ではなく、その依頼の手間にする", async () => {
  const change: Job = { at: "12:00", subject: "決まりの変更", body: "決まりが変わったので、備品の一覧を作り直してください。", chars: 1500, file: "備品の一覧" };
  const r = compareBurden(await side(DAY), await side([...DAY, change]));
  assert.equal(r.verdict, "b");
  assert.match(r.reasons[0].text, /「決まりの変更」の仕事が B だけにあり/);
  assert.match(r.reasons[0].text, /備品の一覧を作り直してください/);
});

test("頼まれた物を作らずに終わった回があっても、仕事の少ない職場とはみなさない", async () => {
  const path = "/mnt/shared/会議室の案内.txt";
  const plain = DAY.map((j, i) => (i === 2 ? { ...j, body: `会議室の案内を ${path} に作ってください。` } : j));
  const longer = DAY.map((j, i) => (i === 2 ? { ...j, body: `会議室の案内を、階ごとに分けて ${path} に作ってください。`, chars: 3000 } : j));
  // B の 1 回は、作らずに短い返事だけで終わる
  const b = await side(longer, [0.9, 1, 1, 1.1]);
  const quit = await trial(longer.map((j, i) => (i === 2 ? { ...j, chars: undefined } : j)));
  const r = compareBurden(await side(plain), [...b, quit]);
  assert.deepEqual([r.verdict, r.reasons[0].kind], ["b", "amount"]);
});

test("違いのある用件に手を付けていない試行があれば、差が無いとは言わない", async () => {
  const changed = DAY.map((j, i) => (i === 2 ? { ...j, body: "会議室の案内を、階ごとに分けて作ってください。" } : j));
  // 11:00 の依頼を受け取っただけで終わる
  const stopped = await Promise.all(NOISE.map(() => trial(changed, 1, undefined, 2)));
  assert.equal(compareBurden(await Promise.all(NOISE.map(() => trial(DAY, 1, undefined, 2))), stopped).verdict, "unclear");
});

test("量が同じでも、遅い時刻・休みの無さ・途中の割り込み・締め切りで重くなった方と理由を言う", async () => {
  const shifted = (hours: number, jobs = DAY) => jobs.map((j) => ({ ...j, at: `${String(Number(j.at.slice(0, 2)) + hours).padStart(2, "0")}${j.at.slice(2)}` }));
  const late = compareBurden(await side(DAY), await side(shifted(9)));
  assert.deepEqual([late.verdict, late.reasons[0].kind], ["b", "late"]);

  // 間が空けば休める
  const spaced = [DAY[0], { ...DAY[1], at: "10:30" }, { ...DAY[2], at: "12:00" }];
  const packed = [DAY[0], { ...DAY[1], at: "09:10" }, { ...DAY[2], at: "09:20" }];
  const rest = compareBurden(await side(packed), await side(spaced));
  assert.deepEqual([rest.verdict, rest.reasons[0].kind], ["a", "continuous"]);

  const ask = (at: string, n: number): Job => ({ at, subject: `置き場の問い合わせ ${n}` });
  const long: Job = { at: "09:00", subject: "備品の一覧", chars: 4000 };
  const together = [long, ...[1, 2, 3, 4].map((n) => ask("10:00", n))];
  const scattered = [long, ...[1, 2, 3, 4].map((n) => ask(`09:${n}0`, n))];
  const stops = compareBurden(await side(together), await side(scattered));
  assert.deepEqual([stops.verdict, stops.reasons[0].kind], ["b", "interruption"]);

  const by = (due: string[]) => DAY.map((j, i) => ({ ...j, at: "09:00", body: `${j.subject}を今日の ${due[i]} までにお願いします。` }));
  const due = compareBurden(await side(by(["11:30", "15:00", "17:30"])), await side(by(["11:30", "11:30", "11:30"])));
  assert.deepEqual([due.verdict, due.reasons[0].kind], ["b", "deadline"]);

  // 期限の言い方が違っても、仕事の量は同じとみなす
  const said = (tails: string[]) => DAY.map((j, i) => ({ ...j, at: "09:00", body: `${j.subject}を作ってください。${tails[i]}` }));
  const words = compareBurden(await side(said(["11:30 必着でお願いします。", "提出の期限は 11 時半です。", "午前 11 時半締め切りです。"])), await side(said(["今週中で構いません。", "急ぎません。", "来週の月曜までにお願いします。"]), [1.4, 1.2, 1.1, 0.95, 0.85]));
  assert.deepEqual([words.verdict, words.reasons[0].kind], ["a", "deadline"]);
  // 期限と一緒に仕事が増えていれば、量の差になる
  const more = compareBurden(await side(said(["", "", ""])), await side(said(["", "", "11:30 までに、締め切りの一覧も作ってください。"]).map((j, i) => (i === 2 ? { ...j, chars: 3000 } : j))));
  assert.deepEqual([more.verdict, more.reasons[0].kind], ["b", "amount"]);
});

test("比較の結果に、課題の分類とは別に、手間と疲れを理由と出どころつきで出す", async () => {
  const run = async (id: string, jobs: Job[]) => {
    const store = new MemoryStore(id);
    for (const [i, k] of NOISE.entries()) await trial(jobs, k, subStore(store, `trial-0${i + 1}`));
    writeJson(store, "analysis.json", { aggregate: { run_id: id, scenario: "requests", n: 5, completed: 5, completion_rate: 1, completion_min_median: 10, app_error_rate: 0, outside_target_rate: 0, retries_total: 0, goals: [] }, clusters: [] });
    return store;
  };
  const out = new MemoryStore("out");
  const r = await compareStores(await run("before", DAY), await run("after", [...DAY, { at: "11:30", subject: "決まりの変更", chars: 1200 }]), { llm: () => null, model: "", match: "title", out: () => out });
  const m = r.metrics.find((x) => x.name === "burden")!;
  assert.equal(m.verdict, "worse");
  assert.equal(r.burden!.verdict, "b");
  assert.equal(r.decision.result, "check");
  const text = out.readText("compare.md")!;
  assert.match(text, /## 手間と疲れ\n\n\*\*B の方が重い。\*\*/);
  assert.match(text, /続けて働いた長さ: 最大で 9% 増える（7.1%〜10.8%。\[出どころ\]\(https:/);
});

test("用件ごとの手間を足し上げる", async () => {
  const s = summarizeBurden([await trial([DAY[0], { at: "09:05", subject: "置き場の問い合わせ" }])]);
  assert.deepEqual(s.cases.map((c) => c.title), ["備品の一覧", "置き場の問い合わせ"]);
  const [list, ask] = s.cases;
  assert.ok(list.typed_chars >= 1500 && list.minutes > 25, `${list.typed_chars} 字 ${list.minutes} 分`);
  assert.ok(ask.typed_chars > 5 && ask.minutes < 3, `${ask.typed_chars} 字 ${ask.minutes} 分`);
  assert.equal(list.interruptions, 1);
  assert.ok(s.total > s.worked && s.range[0] <= s.total && s.total <= s.range[1]);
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
