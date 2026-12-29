// 手間と疲れ。同じ仕事で負担だけが違う 2 つの職場を見分け、AI の書きぶりの差と、同じ職場どうしでは差を出さないことを確かめる。
import assert from "node:assert/strict";
import test from "node:test";
import { burdenLines, compareBurden, dueOf, readWork, summarizeBurden, type Work } from "../src/core/burden.ts";
import { pairCases } from "../src/core/burden-given.ts";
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

test("同じ職場どうしは、AI の書く長さがばらついても差を出さない", async () => {
  const r = compareBurden(await side(DAY), await side(DAY, [1.4, 1.2, 1.1, 0.95, 0.85]));
  assert.equal(r.verdict, "same");
  assert.ok(r.rows.length && r.rows.every((x) => x.a === x.b && x.share === undefined));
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
  // 表は、効いた順に両側の値を並べる
  assert.equal(late.rows[0].of, "late");
  assert.equal(late.rows[0].a, 0);
  assert.ok(late.rows[0].b > 60 && late.rows[0].share! > 0.8);
  assert.ok(Math.abs(late.rows.reduce((n, x) => n + x.share!, 0) - 1) < 0.01);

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
  // 数えているのは届いた連絡。課題と 1 日の線の「割り込み」（手を止めるしかなかったもの）とは別の呼び方にする
  assert.match(stops.reasons[0].text, /^仕事の途中で連絡が届く。/);
  assert.ok(![...stops.reasons.map((r) => r.text), ...burdenLines(stops.b)].some((x) => x.includes("割り込み")));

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

test("件名や本文の時刻だけが違う用件は、同じ用件として量をそろえ、締め切りの違いとして扱う", async () => {
  const by = (due: string[]) => DAY.map((j, i) => ({ ...j, at: "09:00", subject: `${j.subject}（${due[i]} まで）`, body: `${j.subject}を今日の ${due[i]} までにお願いします。`, file: j.subject }));
  const r = compareBurden(await side(by(["11:30", "15:00", "17:30"])), await side(by(["11:30", "11:30", "11:30"]), [1.4, 1.2, 1.1, 0.95, 0.85]));
  assert.deepEqual([r.verdict, ...r.reasons.map((x) => x.kind)], ["b", "deadline"]);
  assert.equal(r.a.worked, r.b.worked);

  // 同じ人から同じ件名が続き、途中に 1 件割り込んでも、対になる用件は変わらない
  const notes: Job[] = ["会議室の椅子を 6 脚に増やしてください。", "コピー用紙を 3 箱、棚に足してください。", "来客用の名札を、名簿の順に作ってください。"].map((body, i) => ({ at: `${9 + i}:00`.padStart(5, "0"), subject: "お願い", body, chars: 900 + i * 300, file: `控え ${i}` }));
  const extra: Job = { at: "09:30", subject: "お願い", body: "傘立ての点検の記録を、月ごとに書き起こしてください。", chars: 1200, file: "傘立て" };
  const [a, b] = [await side(notes), await side([notes[0], extra, notes[1], notes[2]])];
  const keyOf = (w: Work, word: string) => [...w.cases].find(([, c]) => c.given.includes(word))![0];
  const paired = pairCases(a, b)[0];
  for (const word of ["椅子", "コピー用紙", "名札"]) assert.equal(keyOf(paired, word), keyOf(a[0], word));
  assert.ok(!a[0].cases.has(keyOf(paired, "傘立て")));
  const more = compareBurden(a, b);
  assert.equal(more.verdict, "b");
  assert.equal(more.reasons.filter((x) => x.kind === "amount").length, 1);
  assert.match(more.reasons.find((x) => x.kind === "amount")!.text, /B だけにあり.*傘立ての点検/);
});

const ROWS = (n: number) => Array.from({ length: n }, (_, i) => `${i + 1} 番の棚には、${["封筒", "電池", "付せん", "ファイル"][i % 4]}が ${10 + i} 個ある。`).join("\n");

test("資料が長いだけなら、読む分だけを理由にし、AI が長く書いた分を理由にしない", async () => {
  const jobs = DAY.map((j, i) => (i === 0 ? { ...j, reads: ["棚の控え.txt"] } : j));
  const long = jobs.map((j, i) => (i === 0 ? { ...j, chars: 2100 } : j));
  const r = compareBurden(await side(jobs, NOISE, { files: { "棚の控え.txt": `棚の中身のまとめ。\n${ROWS(4)}` } }), await side(long, NOISE, { files: { "棚の控え.txt": `見回った人の書き込みを、順に写した控え。\n${ROWS(300).replaceAll("棚には", "棚を見たところ")}` } }));
  assert.equal(r.verdict, "b");
  const amount = r.reasons.find((x) => x.kind === "amount")!;
  assert.match(amount.text, /^読む資料が長い。.*「棚の控え\.txt」が \d+ 字から \d+ 字/);
  assert.doesNotMatch(r.reasons.map((x) => x.text).join(), /書く字/);
  assert.ok(amount.minutes < r.b.worked - r.a.worked, `${amount.minutes} 分`);
});

test("片方だけの資料は、何の代わりに何を読むのかを言い、頼む文は違う文だけを引く", async () => {
  const body = (line: string) => `お疲れさまです。\n備品の一覧を ${shared("備品の一覧.txt")} に作ってください。\n${line}\nよろしくお願いします。`;
  const ready: Job = { ...DAY[0], body: body("数は集計の表にまとまっています。"), reads: ["集計.txt"] };
  const raw: Job = { ...DAY[0], body: body("集計の表は無いので、階ごとの控えから数えてください。"), reads: ["1階.txt", "2階.txt"], chars: 3000 };
  const r = compareBurden(await side([ready, ...DAY.slice(1)], NOISE, { files: { "集計.txt": `数の合計。\n${ROWS(3)}` } }), await side([raw, ...DAY.slice(1)], NOISE, { files: { "1階.txt": `1 階の控え。\n${ROWS(40)}`, "2階.txt": `2 階の控え。\n${ROWS(50)}` } }));
  assert.deepEqual([r.verdict, r.reasons[0].kind], ["b", "amount"]);
  const { text } = r.reasons[0];
  assert.match(text, /A にある「集計\.txt」（\d+ 字）の代わりに「1階\.txt」「2階\.txt」（\d+ 字）を読む/);
  assert.match(text, /B は依頼の文に「集計の表は無いので、階ごとの控えから数えてください」とある、A は依頼の文に「数は集計の表にまとまっています」とある/);
  assert.doesNotMatch(text, /お疲れさま|よろしく/);
});

test("ほかの人の決まりの違いは、その人が伝えた文だけを引く", async () => {
  const rule = "備品の一覧は、棚ごとに分けて、置き場の写真の番号も書くこと。";
  const people = (own: string) => parseWorld(office({ name: "office", people: [STAFF, { id: "chief", name: "主任", role: "総務の主任", goal: "決まりを守ってもらう", knowledge: [own, "受付の内線は 11 番、倉庫の内線は 12 番。"], behavior: "reactive" }] }), parts);
  const jobs = (told: string, chars: number) => DAY.map((j, i) => (i === 0 ? { ...j, chars, tell: { from: "chief", body: told } } : j));
  const plain = "備品の一覧は、品名と数だけでよい。";
  const r = compareBurden(await side(jobs(plain, 1500), NOISE, { world: people(plain) }), await side(jobs(rule, 3200), NOISE, { world: people(rule) }));
  assert.deepEqual([r.verdict, r.reasons[0].kind], ["b", "amount"]);
  assert.match(r.reasons[0].text, /B は主任の決まりに「備品の一覧は、棚ごとに分けて、置き場の写真の番号も書くこと」とある/);
  assert.doesNotMatch(r.reasons[0].text, /内線/);
});

test("席を離れる仕事の決まりが違えば、増えた分と、その仕事の名前を言う", async () => {
  const away = (minutes: number) => ({ world: parseWorld({ ...office({ name: "office", people: [STAFF] }), work_time: [{ name: "倉庫で数を数える", when: { new_files: { dir: shared("") } }, minutes }] }, parts) });
  const r = compareBurden(await side(DAY, NOISE, away(10)), await side(DAY, NOISE, away(50)));
  assert.deepEqual([r.verdict, r.reasons[0].kind], ["b", "amount"]);
  assert.match(r.reasons[0].text, /席を離れる仕事が 40 分多い（倉庫で数を数える）/);
});

test("片側にしかいない人は、その日の仕事が無い人として比べる", async () => {
  const both = { world };
  const wider = { world: parseWorld(office({ name: "office", people: [STAFF, { id: "helper", name: "応援", role: "総務", goal: "聞かれたことに答える", behavior: "reactive" }] }), parts) };
  const asked = DAY.map((j, i) => (i === 0 ? { ...j, tell: { from: "helper", body: `棚ごとの控えを書き出しました。${ROWS(40)}` } } : j));
  for (const only of ["a", "b"] as const) {
    for (const works of [true, false]) {
      const label = `${only} だけにいる人が${works ? "仕事をする" : "仕事をしない"}`;
      const more = await side(works ? asked : DAY, NOISE, wider);
      const less = await side(DAY, NOISE, both);
      const compare = (n: number) => (only === "a" ? compareBurden(more.slice(0, n), less.slice(0, n)) : compareBurden(less.slice(0, n), more.slice(0, n)));
      const r = compare(5);
      assert.equal(r.verdict, works ? only : "same", label);
      assert.deepEqual((["a", "b"] as const).map((s) => r[s].cases.some((c) => c.actor === "helper")), (["a", "b"] as const).map((s) => works && s === only), label);
      assert.ok(r.reasons.length && r.reasons.every((x) => x.text && Number.isFinite(x.minutes)), label);
      // 回数が足りず、まだ言えないときの集計も出せる
      assert.deepEqual([compare(2).verdict, compare(2).reasons.length], ["unclear", 1], label);
    }
  }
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
