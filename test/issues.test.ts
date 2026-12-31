// 課題の組み立て: 記録から拾う線・評価役のまとまりとの合流・並び・決まりの迷い。人は台本。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { countBurden, spentOn } from "../src/core/burden.ts";
import { countLines, countText, dayOf } from "../src/core/burden-compare.ts";
import { findBurdens } from "../src/core/burden-find.ts";
import type { DoubtReport } from "../src/core/doubts.ts";
import { awayAt, checker, type Event } from "../src/core/issue-check.ts";
import { copiedDocs, findIn, groupsOf, lostIn, measure, messageOf, pictureOf, quotedIn, readTrial, sheetsOf, talkOf, typedIn, type TrialRecord } from "../src/core/issue-finds.ts";
import { buildIssues, order, rulesOf, sizeText, type Issue, type Size, type Weighed } from "../src/core/issues.ts";
import { recheckClusters, ruleIssue, type Finding, type RunJudgement } from "../src/core/judge.ts";
import type { LlmProvider } from "../src/core/llm.ts";
import { MemoryEnvironment } from "../src/core/memory-env.ts";
import { personOf, staffOf, withNames, withoutIds, withoutMail, type Named } from "../src/core/names.ts";
import { createParts } from "../src/core/parts.ts";
import { noRest } from "../src/core/rest.ts";
import type { RuleText } from "../src/core/rules-text.ts";
import { runWorld } from "../src/core/run.ts";
import { formatClock, parseClock } from "../src/core/schema.ts";
import { MemoryStore, writeJson } from "../src/core/store.ts";
import { parseScenario, parseWorld } from "../src/core/validate.ts";
import { minutesOf, numberedOf, numberedText, type Spot, type Wrote } from "../src/core/written-lines.ts";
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

async function trial(mails: Mail[], moves: Record<string, Move[]>, no = 1, place = world): Promise<TrialRecord> {
  const events = mails.map((m, i) => ({ id: `e${i}`, type: "external", at: m.at, action: { kind: "mail", from: "desk@example.org", from_name: "受付の森", to: [`${m.to}@example.test`], subject: m.subject, body: m.body } }));
  const scenario = parseScenario({ name: "requests", start: "09:00", stop: { at: "21:00" }, events }, place, parts);
  const env = new MemoryEnvironment(place);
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
  await runWorld({ world: place, scenario, env, store, llm, runId: "r" });
  writeJson(store, "run_meta.json", { ...JSON.parse(store.readText("run_meta.json")!), trial: no });
  const record = readTrial(store, no - 1);
  stores.set(record, store);
  return record;
}
const stores = new WeakMap<TrialRecord, MemoryStore>();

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
    assert.deepEqual(i.evidence.outputs.map((o) => [o.doc.title, o.of]), [["台帳", "copy"]]);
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
  assert.deepEqual(i.evidence?.type === "docs" && [i.size.of, i.evidence.outputs.map((o) => o.of)], ["type", ["type"]]);
  // 職場の外の人は、差出人の名前で指す
  assert.deepEqual(i.asks.map((a) => a.to), ["sato", "受付の森"]);
});

test("書き直しの元は、書いた後に初めて見た連絡。差し戻しは同じ用件でも元になり、最初の依頼の読み直しは元にならない", async () => {
  const long = (n: number) => list(`申請書 ${n} 版`, 5).replaceAll("円", `円（${n} 階で使う）`);
  const start: Move[] = [{ mail: "備品の申請" }, write("申請書", long(1))];
  const again = await trial([ORDER], { sato: [...start, { mail: "備品の申請" }, write("申請書", long(2))] });
  assert.deepEqual(find([again]), []);
  const back = await trial([ORDER], {
    sato: [...start, send("takahashi", "申請書の確認", "申請書を確認してください。"), { mail: "Re: 申請書の確認" }, write("申請書", long(2))],
    takahashi: [{ mail: "申請書の確認" }, send("sato", "Re: 申請書の確認", "2 階の分に直して、書き直してください。")],
  });
  const redo = find([back]).find((i) => i.title.includes("書き直している"))!;
  assert.ok(redo.evidence?.type === "docs");
  assert.deepEqual(redo.evidence.sources.map((d) => d.fields[0].text), ["2 階の分に直して、書き直してください。"]);
  assert.deepEqual(redo.asks[1], { to: "takahashi", text: "「Re: 申請書の確認」で伝えたことは、書き始める前に決まっていましたか" });
});

test("名前だけが同じで、中身を新しく書いた物は、写しと呼ばない", async () => {
  const rooms = ["第一会議室", "第二会議室", "南の応接室", "北の応接室", "二階の休憩室"];
  const table = (head: string, cell: (n: number) => string) => [head, ...Array.from({ length: 30 }, (_, n) => `${rooms[n % 5]}（${Math.floor(n / 5) + 1} 週）: ${cell(n)}`)].join("\n");
  const day = await trial([ORDER], { sato: [{ mail: "備品の申請" }, write("部屋の表", table("部屋の表", (n) => `席 ${n + 4}、窓あり`)), write("掃除の当番", table("掃除の当番", (n) => `${n + 1} 番の人が床と机を拭き、終わったら札を裏返して鍵を ${n + 2} 番の箱へ戻す`))] });
  assert.deepEqual(find([day]).filter((i) => i.title.includes("書")), []);
});

/** 用紙の形。欄の名前が同じでも、題材の違う中身を入れられる。 */
const form = (labels: string[], n: number) => labels.map((x, i) => `${x}: ${`${n} 番の用紙の ${i + 1} 番目の欄に書く中身`.repeat(4)}`).join("\n");

test("欄の名前の半分より多くが同じ物を 3 回書いたら課題にし、いくつか同じだけの別の物は数えない", async () => {
  const day = (labels: string[][]) => trial([1, 2, 3].map((n) => ({ ...ORDER, at: `09:0${n}`, subject: `頼みごと ${n}` })), { sato: labels.flatMap((xs, n) => [{ mail: `頼みごと ${n + 1}` }, write(["鍵の貸出票", "部屋の予約票", "清掃の点検票"][n], form(xs, n + 1))]) });
  const same = ["日付", "名前", "場所", "数量", "理由", "返す日"];
  const [i, ...rest] = find([await day([same, same, same])]).filter((x) => x.kind === "effort");
  assert.deepEqual(rest, []);
  assert.equal(i.title, "「鍵の貸出票」と同じ形の物を、3 回はじめから書いている");
  assert.match(i.work!, /^頼みごと \d など 3 件$/);
  // 1 つ目は、どうしても書く。その分は大きさに入っていない
  assert.ok(i.evidence?.type === "docs");
  assert.deepEqual(i.evidence.outputs.map((o) => o.of), [null, "type", "type"]);
  assert.ok(Math.abs(i.evidence.outputs.slice(1).reduce((a, o) => a + o.min, 0) - i.size.value) <= 1);
  const shared = same.slice(0, 3);
  const apart = [["棚の番号", "鍵の色", "預かった人", "本数"], ["使う席", "飲み物", "画面", "片付け"], ["床", "窓", "ごみ", "洗剤"]].map((own) => [...shared, ...own]);
  assert.deepEqual(find([await day(apart)]).filter((x) => x.kind === "effort"), []);
});

test("時刻の「:」では文を切らない。連絡の題は、本文に同じ言葉があっても付ける", async () => {
  const body = "帰り: 17:00 に会場を出て、17:45 ごろ着く";
  const r = await trial([ORDER], { sato: [{ mail: "備品の申請" }, write("予定", list(body, 5)), write("控え", list(body, 5)), send("takahashi", "予定の確認", "佐藤です。予定の確認をお願いします。")] });
  const docs = find([r]).find((i) => i.size.of === "copy")!.evidence;
  assert.ok(docs?.type === "docs");
  assert.deepEqual(docs.outputs[0].doc.fields[0], { name: "帰り", text: "17:00 に会場を出て、17:45 ごろ着く" });
  assert.ok(messageOf(r, r.trace.productions.find((p) => p.subject === "予定の確認")!).text.startsWith("予定の確認\n佐藤です"));
});

const PEOPLE: Named[] = [{ id: "sato", name: "佐藤", mail: "sato@example.test" }, { id: "desk@example.org", name: "受付の森", outside: true }];

test("人は、id・アドレス・アドレスの前半・名前のどれでも引き、文の中の id も名前にする", () => {
  assert.deepEqual(["sato", "sato@example.test", "佐藤", "desk", "desk@example.org", "mori"].map((x) => personOf(PEOPLE, x)?.name), ["佐藤", "佐藤", "佐藤", "受付の森", "受付の森", undefined]);
  assert.equal(withNames(PEOPLE, "sato が desk に聞き、sato@example.test へ返した。other@example.org は知らない"), "佐藤 が 受付の森 に聞き、佐藤 へ返した。アドレス は知らない");
  assert.equal(withNames(PEOPLE, "sato は、ログイン名「sato」を打った"), "佐藤 は、ログイン名「sato」を打った", "引いた字は変えない");
  assert.equal(withNames(PEOPLE, "the desk is wide。/mnt/desk/sato.txt を開く"), "the desk is wide。/mnt/desk/sato.txt を開く");
  assert.equal(withoutMail(PEOPLE, "desk（desk@example.org）に渡す"), "desk（受付の森）に渡す");
  // 評価役の文は、id だけを名前にする。アドレス・ファイル名・パスの中は替えない
  const kept = "sato@example.test と x.sato@example.org へ、sato.txt・C:\\sato\\控え・/mnt/sato/控え.txt を送った";
  assert.equal(withoutIds(PEOPLE, kept), kept);
  assert.equal(withoutIds(PEOPLE, "17:44 にsatoが、佐藤（sato）の控えをdeskに頼んだ"), "17:44 に佐藤が、佐藤の控えを受付の森に頼んだ");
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
  assert.deepEqual([i.title, i.actor, i.size], ["高橋からの連絡を、佐藤が最後まで開いていない", "sato", { of: "unseen", value: 1, unit: null }]);
  assert.ok(i.evidence?.type === "messages" && "from" in i.evidence.list[0] && i.evidence.list[0].seen === null);
});

test("開かないまま返事をした連絡・届いてすぐ記録が終わった連絡・社員でない人への連絡は、見ていないと言わない", async () => {
  const tell = send("sato", "納期の変更", "椅子の納期が、金曜から翌週の火曜に変わりました。");
  const day = (at: string, sato: Move[]) => trial([ORDER], { sato, takahashi: [{ at, ...tell }] });
  const unseen = (r: TrialRecord) => find([r]).filter((i) => i.size.of === "unseen");
  const work: Move[] = [{ mail: "備品の申請" }, { at: "12:00", ...write("控え", "控え") }];
  assert.equal(unseen(await day("09:20", work)).length, 1);
  assert.deepEqual(unseen(await day("09:20", [...work, send("takahashi", "Re: 納期の変更", "承知しました。")])), []);
  assert.deepEqual(unseen(await day("11:50", work)), []);
  const r = await trial([ORDER], { sato: [{ mail: "備品の申請" }, { action: { type: "send_mail", to: ["desk@example.org"], subject: "備品の申請書", body: "申請書を出しました。" } }] });
  const sent = r.steps.find((s) => (s.action as { type: string }).type === "send_mail")!.step;
  const { evidence } = find([r], judged({ steps: [sent], facts: [], kind: "miscommunication" })).find((i) => i.cluster)!;
  assert.ok(evidence?.type === "messages" && evidence.list.every((m) => !("seen" in m)));
});

test("聞かれたことに答えた連絡は、返事を待っているとも、確かめているとも数えない", async () => {
  const day = await trial([ORDER], {
    takahashi: [send("sato", "椅子の数", "椅子は何脚ですか。教えてください。"), { mail: "Re: 椅子の数" }],
    sato: [{ mail: "椅子の数" }, send("takahashi", "Re: 椅子の数", "10 脚です。足りなければ教えてください。"), { at: "12:00", mail: "備品の申請" }, write("控え", "控え")],
  });
  assert.deepEqual(find([day]).filter((i) => i.actor === "sato"), []);
});

/** 同じ人から 3 回、短い問いが届く日。 */
const asked = (qs: [string, string][]) => trial(qs.map(([subject, body], n) => ({ at: `09:0${n + 1}`, to: "sato", subject, body: `佐藤さん、${body}\n/mnt/shared/総務/資料/よくある質問.txt に書いてあると思います。\n返信で教えてください。` })), {
  sato: qs.flatMap(([subject]) => [{ mail: subject }, { action: { type: "send_mail", to: ["desk@example.org"], subject: `Re: ${subject}`, body: "確かめて返事をします。" } }]),
});

test("同じことを聞かれた回数は、決まり文句と資料の置き場所を除いた中身で数える", async () => {
  const titles = async (qs: [string, string][]) => find([await asked(qs)]).filter((i) => i.size.of === "asked").map((i) => i.title);
  const again = ["受付の森が佐藤に、同じことを 3 回聞いている"];
  assert.deepEqual(await titles([["会議室の鍵", "会議室の鍵はどこですか。"], ["会議室の鍵の場所", "会議室の鍵の場所はどこでしょうか。"], ["鍵", "会議室の鍵が見つかりません。どこの棚ですか。"]]), again);
  assert.deepEqual(await titles([["用紙の注文", "コピー用紙の注文の締め切りは何日ですか。"], ["注文の締め切り", "コピー用紙の注文は何日が締め切りでしたか。"], ["用紙", "コピー用紙の注文の締め切り日を忘れました。"]]), again);
  assert.deepEqual(await titles([["会議室の鍵", "会議室の鍵はどこですか。"], ["用紙の注文", "コピー用紙の注文の締め切りは何日ですか。"], ["名札の色", "来客の名札は何色ですか。"]]), []);
  assert.deepEqual(await titles([["駐車場", "駐車場は何台まで停められますか。"], ["休みの届け", "休みの届けは誰に出しますか。"], ["電球", "切れた電球はどこに捨てますか。"]]), []);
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

test("割り込みを課題と呼ぶかは、手を止めるしかなかった回数で決める", async () => {
  const day = (from: number, times = 3) => inTurn([{ at: "09:00", subject: "棚の報告", times: 200 }, ...[0, 1, 2, 3, 4].map((n) => ({ subject: `質問 ${n + 1}`, times, at: formatClock(parseClock("09:00") + (from + n * 4) * 60_000).slice(0, 5) }))]);
  const stops = (r: TrialRecord) => strains(r).filter((i) => i.size.of === "interrupt").map((i) => i.size.value);
  assert.deepEqual(stops(await day(5)), [5]);
  assert.deepEqual(stops(await day(5, 0)), []);
  assert.deepEqual(stops(await day(55)), []);
});

test("割り込みの数は、題・大きさ・数えた位置・1 日の線で同じ", async () => {
  // 後の 2 つは読むだけなので、手を止めるしかなかったとは言えない。課題と呼ぶ線には入れないが、割り込みとしては数える
  const asks = [...[5, 9, 13, 17, 21].map((m) => ({ m, times: 3 })), ...[25, 29].map((m) => ({ m, times: 0 }))];
  const r = await inTurn([{ at: "09:00", subject: "棚の報告", times: 200 }, ...asks.map(({ m, times }, n) => ({ subject: `質問 ${n + 1}`, times, at: `09:${String(m).padStart(2, "0")}` }))]);
  const { issues, days } = buildIssues([r], NONE);
  const i = issues.find((x) => x.size.of === "interrupt")!;
  assert.match(i.title, new RegExp(`${i.size.value} 回割り込まれる$`));
  assert.equal(i.counted?.length, i.size.value);
  assert.ok(i.size.value > 5, String(i.size.value));
  const { span } = i.evidence as Extract<Issue["evidence"], { type: "day" }>;
  assert.deepEqual(i.counted!.map((x) => x.from), days[0].interrupts.filter((t) => t >= span.from && t <= span.to));
});

test("席を立った回は、続いていても、間にほかの仕事や休みがあっても、1 本につなげない", async () => {
  const r = await busy("09:00");
  const [from, m] = [parseClock("09:10"), 60_000];
  const out = (at: number, minutes: number, n: number) => ({ id: `away${n}`, type: "work_time", actor: "sato", t: from + at * m, start: formatClock(from + at * m), minutes, name: "見回り" }) as unknown as TrialRecord["facts"][number];
  r.facts.push(out(0, 10, 1), out(10, 10, 2), out(60, 15, 3));
  const at = [[0, 10], [10, 20], [60, 75]].map(([a, b]) => ({ from: from + a * m, to: from + b * m }));
  const { acts } = buildIssues([r], NONE).days[0];
  assert.deepEqual(acts.filter((a) => a.act === "away").map(({ from, to }) => ({ from, to })), at);
  assert.ok(acts.every((a, i) => !i || a.from >= acts[i - 1].from));
  // 大きさは、数えた回を足した長さ
  assert.deepEqual(measure(r, "sato", [{ from: 0, to: Infinity }], "away"), { size: { of: "away", value: 35, unit: "min" }, loss: 35, counted: at });
});

test("書いた物の分が大きさの一部だと言うのは、大きさに数えた手で、その人が書いた物だけのとき", () => {
  const typed = (step: number, min: number) => ({ step, pace: { type: min * 60_000 } });
  const r = { steps: [typed(1, 12), typed(2, 11), typed(3, 2), typed(4, 20)] } as unknown as TrialRecord;
  const wrote = (actor: string, min: number, ...steps: number[]) => ({ actor, min, steps }) as unknown as Parameters<ReturnType<typeof typedIn>>[0][number];
  const [a, b] = [wrote("sato", 12, 1), wrote("sato", 11, 2)];
  assert.equal(typedIn(r, "sato", [1, 2, 3])([a, b]), "type");
  // 絵に入らない書類がある・ほかの人が書いた・数えた手の外で書いた
  assert.deepEqual([typedIn(r, "sato", [1, 2, 3, 4])([a, b]), typedIn(r, "ito", [1, 2])([a, b]), typedIn(r, "sato", [1])([a, b])], [null, null, null]);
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
  const due = (r: TrialRecord) => find([r]).filter((i) => i.size.of === "due").map((i) => [i.title, i.size.value, i.evidence?.type === "day" && i.evidence.span.cases]);
  assert.deepEqual(due(await dues(110)), [["11:00 の締め切りが 3 つ重なる", 3, ["報告 1", "報告 2", "報告 3"]]]);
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

test("続けて頼まれた席を離れる仕事は、記録の時刻が同じでも、始まりの時刻に置く", () => {
  const t = parseClock("10:00");
  const at = (start: string) => awayAt({ type: "work_time", t, start, minutes: 30 } as unknown as Parameters<typeof awayAt>[0]);
  assert.deepEqual([at("10:00:00"), at("10:30:00")], [{ from: t, to: t + 30 * 60_000 }, { from: t + 30 * 60_000, to: t + 60 * 60_000 }]);
});

test("回によって違う数は、題では幅で言う", async () => {
  const day = (places: string[], no: number) => trial([ORDER], { sato: [{ mail: "備品の申請" }, ...["申請書", ...places].map((x) => write(x, list(x, 5)))] }, no);
  const [i, ...rest] = find([await day(["台帳", "控え"], 1), await day(["台帳", "控え", "一覧"], 2)]);
  assert.deepEqual(rest, []);
  assert.deepEqual([i.title, i.trials], ["「申請書」の内容を 2〜3 か所に書き写している", [1, 2]]);
});

test("課題の前の検査は、挙げた回・人・手・ファイルが記録に無いものと、題の言うことが記録と違うものを落とす", async () => {
  const r = await trial([ORDER], { sato: [{ mail: "備品の申請" }, write("申請書", list("申請書", 5)), write("台帳", list("台帳", 5))] });
  const ok = checker([r]);
  const [f] = findIn(r);
  assert.ok(f.claim.says === "copied" && ok(f));
  const { claim } = f;
  const wrong: Partial<Event>[] = [
    { trial: 2 }, { actor: "takahashi" }, { steps: [999], facts: [] },
    { claim: { ...claim, to: [...claim.to, { object: "/mnt/shared/控え.txt", title: "控え" }] } },
    { claim: { ...claim, to: [...claim.to, ...claim.to] } },
    { claim: { ...claim, from: claim.to[0], to: [claim.from] } }, // 後に書いた物は、先に書いた物の元ではない
    { claim: { says: "scratch", things: [claim.from, { object: "/mnt/shared/控え.txt", title: "控え" }] } },
    { claim: { says: "stops", from: 0, to: parseClock("21:00"), stops: 1 } },
  ];
  assert.deepEqual(wrong.map((x) => ok({ ...f, ...x })), wrong.map(() => false));
  const cited = { trial: 1, actor: "sato", steps: f.steps, facts: f.facts };
  assert.deepEqual(["/mnt/shared/台帳.txt に書いた", "/mnt/shared/納品書.txt に書いた"].map((said) => ok({ ...cited, said })), [true, false]);
  // 送った手の結果だけを挙げていても、誰に届いた連絡かは同じ手の事実から分かる
  const talk = await trial([{ ...ORDER, to: "takahashi" }], { takahashi: [send("sato", "備品の申請", "申請書は棚にあります。")], sato: [{ mail: "備品の申請" }] });
  const { step } = talk.facts.find((x) => x.type === "mail_sent" && x.actor === "takahashi")!;
  const facts = [talk.facts.find((x) => x.type === "action_result" && x.step === step)!.id!];
  assert.deepEqual(["sato", "takahashi", null].map((actor) => checker([talk])({ trial: 1, actor, steps: [], facts })), [true, true, true]);
});

const finding = (f: object) => ({ title: "t", signature: "s", severity: "medium", effect: "detour", observed: "", actor_view: "", impact: "", root_cause: "", fix: "", ...f });
const judged = (f: { steps: number[]; facts: string[]; cause?: string; kind?: string; asks?: object[]; more?: object }): RunJudgement => ({
  run_dir: "r", model: "m", n: 1, llm: { calls: 0, cost_usd: 0, wall_ms: 0 },
  trials: [{ trial: 1, dir: "trial-01", model: "m", rejected: [], llm: {}, findings: [finding({ actor: "sato", cause: f.cause ?? "work_process", work_process_kind: f.kind, steps: f.steps, evidence: { facts: f.facts, screenshots: [] }, asks: f.asks, ...f.more })] }],
  clusters: [{ id: "c1", title: "承認が遅れて発注が止まった", cause: f.cause ?? "work_process", severity: "medium", members: [{ trial: 1, index: 0 }], trials: [1], k: 1, n: 1, rate: 1 }],
}) as unknown as RunJudgement;

test("評価役のまとまりと記録の課題は、根拠の手か連絡が重なれば 1 件にする。題の言葉では決めない", async () => {
  const r = await waiting("11:00");
  const [own] = find([r]);
  const same = find([r], judged({ steps: own.refs[0].steps, facts: [], kind: "waiting_for_confirmation" }));
  assert.deepEqual(same.map((i) => [i.title, i.cluster]), [[own.title, "c1"]]);
  const asks = [{ to: "sato", text: "発注の前に、誰に確かめていますか" }];
  const first = r.steps.find((s) => s.actor === "sato")!.step;
  const other = find([r], judged({ steps: [first], facts: [], kind: "miscommunication", asks }));
  assert.equal(other.length, 2);
  // 大きさは、何に使った時間かで言う。待った手を挙げた属人化は、聞いた回数ではなく待った時間
  const sizes = (kind: string, steps: number[]) => find([r], judged({ steps, facts: [], kind })).find((i) => i.cluster)!.size;
  const wait = r.steps.find((s) => s.actor === "sato" && (s.action as { type: string }).type === "wait" && s.t > parseClock("09:10"))!.step;
  assert.deepEqual([sizes("person_dependency", [wait]).of, sizes("person_dependency", [first])], ["wait", { of: "blocked", value: 1, unit: "trials" }]);
  // @ts-expect-error 1 つの記号の単位は 1 つ
  const mixed: Size = { of: "asked", value: 3, unit: "min" };
  assert.ok(mixed);
  assert.deepEqual(other.find((i) => i.cluster)!.asks, asks);
  // 模擬の都合で起きたと評価役が見たものは、記録からも出さない
  assert.deepEqual(find([r], judged({ steps: own.refs[0].steps, facts: [], cause: "simulation_artifact" })), []);
  // 画面の課題は、同じ手でも別の出来事
  assert.deepEqual(find([r], judged({ steps: own.refs[0].steps, facts: [], cause: "app_ux" })).map((i) => i.kind).sort(), ["app", "gap"]);
});

test("まとまりと記録の課題を合わせても、題の言うことが起きた回だけを数える。別の人の話の回（画面の課題を除く）と、記録に無い事実を挙げた回は数えない", async () => {
  const wrote = (no: number, ...books: string[]) => trial([ORDER], { sato: [{ mail: "備品の申請" }, write("申請書", list("申請書", 5)), ...books.map((x) => write(x, list(x, 5)))], takahashi: [write("掃除の当番", "当番")] }, no);
  const records = [await wrote(1, "台帳"), await wrote(2), await wrote(3), await wrote(4)];
  const [own] = find(records);
  assert.deepEqual([own.title, own.trials], ["「申請書」と同じ内容を、「台帳」にも書いている", [1]]);
  const factOf = (r: TrialRecord, actor: string) => r.facts.find((f) => f.type === "file_created" && f.actor === actor)!.id!;
  const j = judged({ steps: own.refs[0].steps, facts: [], kind: "duplicate_or_rework" });
  const again = (trial: number, fact: string) => ({ key: "c1", trial, result: "occurred", facts: [fact], reason: "" });
  Object.assign(j.clusters[0], { n: 4, rechecks: [again(2, factOf(records[1], "sato")), again(3, factOf(records[2], "takahashi")), again(4, "f9999")] });
  assert.deepEqual(find(records, j).map((i) => [i.title, i.trials]), [["承認が遅れて発注が止まった", [1, 2]]]);
  // 画面の課題は、だれが見ても同じ画面の話なので、別の人が見た回も数える
  j.clusters[0].cause = "app_ux";
  assert.deepEqual(find(records, j).filter((i) => i.kind === "app").map((i) => i.trials), [[1, 2, 3]]);
});

test("記録から拾った課題は、拾う線に届かない回でも、同じ物で題のとおりのことが起きていれば数える", async () => {
  const day = (no: number, times: number, ...books: string[]) => trial([ORDER], { sato: [{ mail: "備品の申請" }, ...["申請書", ...books].map((x) => write(x, list(x, times)))] }, no);
  const [i, ...rest] = find([await day(1, 5, "台帳"), await day(2, 1, "台帳"), await day(3, 5)]);
  assert.deepEqual([rest.length, i.title, i.trials, i.refs.map((r) => r.steps.length > 0)], [0, "「申請書」と同じ内容を、「台帳」にも書いている", [1, 2], [true, true]]);
});

test("仕事の欄は、挙げた手が書いた物の用件にする。根拠に挙がった連絡や、読んだだけの前の書類の用件にはしない", async () => {
  const table: Mail = { at: "09:00", to: "sato", subject: "棚の表", body: "/mnt/shared/棚の表.txt を作ってください。" };
  const notice: Mail = { at: "10:00", to: "sato", subject: "棚の案内", body: "/mnt/shared/棚の案内.txt を書いてください。" };
  const r = await trial([table, notice], { sato: [{ mail: "棚の表" }, write("棚の表", "北の棚 3 段"), { mail: "棚の案内" }, { action: { type: "read_file", path: "/mnt/shared/棚の表.txt" } }, write("棚の案内", "北の棚は 4 段です")] });
  const stepOf = (type: string, n = 0) => r.steps.filter((s) => (s.action as { type: string }).type === type)[n].step;
  const came = r.facts.filter((f) => f.type === "mail_sent").map((f) => f.id!);
  const work = (steps: number[], facts: string[] = []) => find([r], judged({ steps, facts, kind: "miscommunication" })).find((i) => i.cluster)!.work;
  assert.equal(work([stepOf("write_file", 1)], [came[0]]), "棚の案内", "近くに届いた連絡は混ぜない");
  assert.equal(work([stepOf("read_file"), stepOf("write_file", 1)], came), "棚の案内");
  assert.equal(work([stepOf("read_file")], [came[0]]), "棚の案内", "読んだ手は、その後に書いた物の用件");
  assert.equal(work([stepOf("write_file")], [came[1]]), "棚の表");
  assert.equal(work([stepOf("write_file"), stepOf("write_file", 1)]), "棚の表 など 2 件", "いくつもの用件にまたがる課題");
});

test("用件を言わないお知らせを開いた後に、フォルダーで頼まれた仕事へ戻ったら、その仕事の用件に数える", async () => {
  const start: Mail = { at: "09:00", to: "sato", subject: "きょうの仕事", body: "仕事の中身は「/mnt/shared/依頼/」に 1 件ずつ入れてあります。" };
  const notice: Mail = { at: "09:30", to: "sato", subject: "時刻のお知らせ", body: "10/19 の 9 時半です。返事は要りません。" };
  const other: Mail = { at: "10:00", to: "sato", subject: "棚の案内", body: "/mnt/shared/控え/棚.txt を書いてください。" };
  const read = (path: string): Move => ({ action: { type: "read_file", path: `/mnt/shared/${path}.txt` } });
  const r = await trial([start, notice, other], { takahashi: [write("依頼/送り状", "送り状を書く。")], sato: [{ mail: "きょうの仕事", at: "09:20" }, { mail: "時刻のお知らせ" }, read("依頼/送り状"), write("送り状", "椅子 3 脚"), { mail: "棚の案内" }, read("依頼/送り状"), write("控え/棚", "北の棚")] });
  const of = (n: number) => r.trace.segments.find((x) => x.steps.includes(r.steps.filter((s) => s.actor === "sato" && ["read_file", "write_file"].includes((s.action as { type: string }).type))[n].step))!.case!.split("\n")[1];
  assert.deepEqual([0, 1, 2, 3].map(of), ["きょうの仕事", "きょうの仕事", "棚の案内", "棚の案内"]);
});

test("前の仕事の書類でも、開いた連絡にそのまま返事をするために読み直した手は、その連絡の用件に数える", async () => {
  const order: Mail = { at: "09:00", to: "sato", subject: "棚の表", body: "/mnt/shared/決まり.txt を見て、/mnt/shared/棚の表.txt を書いてください。" };
  const question: Mail = { at: "10:00", to: "sato", subject: "ラベルの色", body: "北の棚のラベルは何色ですか。" };
  const read: Move = { action: { type: "read_file", path: "/mnt/shared/決まり.txt" } };
  const reply = send("takahashi", "Re: ラベルの色", "青です。");
  const day = async (...after: Move[]) => {
    const r = await trial([order, question], { takahashi: [write("決まり", "北は青。")], sato: [{ mail: "棚の表", at: "09:20" }, read, write("棚の表", "北 青"), { mail: "ラベルの色" }, read, ...after] });
    const again = r.steps.filter((s) => s.actor === "sato" && (s.action as { type: string }).type === "read_file")[1].step;
    return r.trace.segments.find((x) => x.steps.includes(again))!.case!.split("\n")[1];
  };
  assert.deepEqual([await day(reply), await day(write("棚の表", "北 青\n南 白"))], ["ラベルの色", "棚の表"]);
});

test("前に書いた物を開き直しただけの手は、置き場の名前ではなく、その時に進めていた仕事の用件に数える", async () => {
  const table: Mail = { at: "09:00", to: "sato", subject: "棚の表", body: "/mnt/shared/棚の表.txt を作ってください。" };
  const notice: Mail = { at: "10:00", to: "sato", subject: "棚の案内", body: "/mnt/shared/棚の案内.txt を書いてください。" };
  const read = (file: string): Move => ({ action: { type: "read_file", path: `/mnt/shared/${file}.txt` } });
  const r = await trial([table, notice], { takahashi: [write("配置図", "北と南")], sato: [{ mail: "棚の表" }, write("棚の表", "北の棚 3 段"), { mail: "棚の案内" }, write("棚の案内", "北の棚は 3 段です"), read("棚の表")] });
  const seen = r.steps.findLast((s) => (s.action as { type: string }).type === "read_file")!.step;
  const work = (steps: number[]) => find([r], judged({ steps, facts: [], kind: "miscommunication" })).find((i) => i.cluster)!.work;
  assert.equal(work([seen]), "棚の案内");
  assert.equal(work([...r.steps.filter((s) => s.actor === "sato" && (s.action as { type: string }).type === "write_file").map((s) => s.step).slice(1), seen]), "棚の案内", "見ただけの用件を足して「など 2 件」と言わない");
});

test("まだ無い文書をいくつもの用件が挙げていれば、初めに頼んだ用件が作る物で、後の用件はそれを使う", async () => {
  const order: Mail = { at: "09:00", to: "sato", subject: "棚の表", body: "/mnt/shared/棚の表.txt を作ってください。" };
  const notice: Mail = { at: "09:10", to: "sato", subject: "棚の案内", body: "/mnt/shared/棚の表.txt を見て、/mnt/shared/棚の案内.txt を書いてください。" };
  const r = await trial([order, notice], { sato: [{ mail: "棚の表", at: "09:20" }, { mail: "棚の案内" }, write("棚の表", "北 青"), write("棚の案内", "北の棚は青です。"), write("棚の表", "北 青\n南 白")] });
  const of = r.steps.filter((x) => (x.action as { type: string }).type === "write_file").map((x) => r.trace.segments.find((g) => g.steps.includes(x.step))!.case!.split("\n")[1]);
  assert.deepEqual(of.slice(0, 2), ["棚の表", "棚の案内"]);
});

test("社員が新しい件名で送った連絡は、件名が挙げている物の用件に数える。途中で付けた件名への返事も、その用件の続き", async () => {
  const first: Mail = { at: "09:00", to: "sato", subject: "棚の貸し出し", body: "北町の田村です。棚を 2 つ借りられるか、確認してください。" };
  const second: Mail = { at: "09:10", to: "sato", subject: "椅子の返却", body: "南町の大野（K-120）です。椅子を返す日を決めてください。" };
  const titleAt = async (subject: string) => {
    const r = await trial([first, second], { sato: [{ mail: "椅子の返却", at: "09:20" }, { mail: "棚の貸し出し" }, send("takahashi", subject, "見てもらえますか。"), { mail: "Re: " + subject }, write("控え", "済み")], takahashi: [{ mail: subject }, send("sato", "Re: " + subject, "見ました。")] });
    return r.steps.filter((s) => (s.action as { type: string }).type === "send_mail").map((s) => r.trace.segments.find((x) => x.steps.includes(s.step))!.case!.split("\n")[1]);
  };
  assert.deepEqual(await titleAt("大野さんの引き取り"), ["椅子の返却", "椅子の返却"], "人の名前");
  assert.deepEqual(await titleAt("K-120 の日取り"), ["椅子の返却", "椅子の返却"], "番号");
  assert.deepEqual(await titleAt("日取りの確認"), ["棚の貸し出し", "棚の貸し出し"], "することを言う語では決めない。今の用件のまま");
  assert.deepEqual(await titleAt("田村さんと大野さんの件"), ["棚の貸し出し", "棚の貸し出し"], "どちらも挙げていれば、今の用件のまま");
  assert.deepEqual(await titleAt("K-120 と田村さんの件"), ["椅子の返却", "椅子の返却"], "番号は名前より確か");
  assert.deepEqual(await titleAt("椅子の返却（日取りの相談）"), ["椅子の返却", "椅子の返却"], "元の件名に言葉を足したもの");
  const told = await trial([first, second], { sato: [{ mail: "椅子の返却", at: "09:20" }, { mail: "棚の貸し出し" }, { action: { type: "say", to: "高橋", text: "大野さんの椅子は、いつ引き取りますか。" } }] });
  assert.equal(told.trace.segments.find((x) => x.steps.includes(told.steps.find((s) => (s.action as { type: string }).type === "say")!.step))!.case!.split("\n")[1], "椅子の返却", "声は、話した中の物で見る");
});
test("休まず続いた長さは、挙がった仕事の所で切らずに、その続きの終わりまで測る。間が空けば、そこまで", async () => {
  const day = async (at: string) => {
    const r = await trial([ORDER], { sato: [{ mail: "備品の申請" }, write("申請書", list("申請書", 3)), { at, ...write("台帳", list("台帳", 3).replaceAll("円", "円（2 階）")) }] });
    const [first] = r.work!.days.find((d) => d.actor === "sato")!.visits, all = measure(r, "sato", [{ from: 0, to: Infinity }], "stretch").size!.value;
    const wrote = r.steps.filter((s) => (s.action as { type: string }).type === "write_file").map((s) => s.began ?? s.t);
    return [measure(r, "sato", [{ from: first.from, to: wrote[1] }], "stretch").size!.value, all];
  };
  const [cut, whole] = await day("09:00");
  assert.equal(cut, whole);
  const [before, late] = await day("15:00");
  assert.ok(before <= late && before < whole, `${before} ${late} ${whole}`);
});

test("規則で拾った課題も、見直しの結果で起きた回を決め、挙がった手から数え直す。別々に拾った同じことは 1 件にする", async () => {
  const labels = ["日付", "名前", "場所", "数量", "理由", "返す日"], names = ["鍵の貸出票", "部屋の予約票", "清掃の点検票"];
  const asked = [1, 2, 3].map((n) => ({ ...ORDER, at: `09:0${n}`, subject: `頼みごと ${n}` }));
  // 2 回目は、同じ 3 つの物を、欄の名前を 1 つずつ変えて書く。欄の名前だけでは、同じ形と分からない
  const day = (no: number, own: boolean) => trial(asked, { sato: names.flatMap((x, n) => [{ mail: `頼みごと ${n + 1}` }, write(`票/${x}`, form(own ? labels.map((l) => `${l}（${n + 1}）`) : labels, n + 1))]) }, no);
  const records = [await day(1, false), await day(2, true)], ok = checker(records), groups = groupsOf(records, ok).filter((g) => g.key.startsWith("scratch"));
  assert.deepEqual(groups.map((g) => g.found.map((f) => f.trial)), [[1]]);
  const wrote = (no: number) => records[no - 1].facts.filter((f) => f.type === "file_created").map((f) => f.id!);
  const rule = { id: "r1", ...ruleIssue(groups[0], records) };
  assert.ok(rule.seen[0].text.includes("「鍵の貸出票」（用件「頼みごと 1」）"), rule.seen[0].text);
  const made = (results: string[], more: object = {}) => find(records, { ...NONE, recorded: [{ ...rule, ...more, rechecks: results.map((result, i) => ({ key: "r1", trial: i + 1, result, facts: wrote(i + 1), reason: "" })) }] } as unknown as RunJudgement).filter((i) => /はじめから書/.test(i.title));
  const seen = (xs: Issue[]) => xs.map((i) => [i.title, i.trials, i.n, i.refs.map((x) => x.steps.length)]);
  const title = "「鍵の貸出票」と同じ形の物を、3 回はじめから書いている";
  assert.deepEqual(seen(find(records).filter((i) => i.title === title)), [[title, [1], 2, [3]]], "見直しの無い前の判定は、拾った回だけ");
  assert.deepEqual(seen(made(["occurred", "occurred"])), [[title, [1, 2], 2, [3, 3]]]);
  assert.deepEqual(seen(made(["occurred", "not_reached"])), [[title, [1], 1, [3]]]);
  assert.deepEqual(made(["not_occurred", "not_occurred"]), []);
  assert.deepEqual(made(["occurred", "occurred"], { title: "票を、毎回はじめから書いている" }).map((i) => i.title), ["票を、毎回はじめから書いている"], "言い直した題を使う");
  // 別々の回から別の名前で拾った同じことは、見直すと同じ手を指す
  const other = await trial(asked, { sato: [1, 0, 2].flatMap((n) => [{ mail: `頼みごと ${n + 1}` }, write(`票/${names[n]}`, form(labels, n + 1))]) }, 2);
  const both = [records[0], other], two = groupsOf(both, checker(both)).filter((g) => g.key.startsWith("scratch"));
  assert.equal(two.length, 2);
  const recorded = two.map((g, k) => ({ id: `r${k + 1}`, ...ruleIssue(g, both), rechecks: both.map((r) => ({ key: `r${k + 1}`, trial: r.trial, result: "occurred", facts: r.facts.filter((f) => f.type === "file_created").map((f) => f.id!), reason: "" })) }));
  assert.deepEqual(find(both, { ...NONE, recorded } as unknown as RunJudgement).filter((i) => /はじめから書/.test(i.title)).map((i) => i.trials), [[1, 2]]);
});

test("用件の一部だけが挙がった負担は、ほかの回でも同じ所だけを数える。用件ごとの量は、その用件に当たっていた間だけを足す", async () => {
  const other: Mail = { at: "13:00", to: "sato", subject: "棚の案内", body: "/mnt/shared/棚の案内.txt を書いてください。" };
  const shelf: Move = write("棚の案内", list("北の棚", 3));
  // 2 回とも、申請書を書き、別の用件の後で、申請書へ 1 行足しに戻る。1 回目だけ、初めの申請書が長い
  const day = (no: number, times: number) => trial([ORDER, other], { sato: [{ mail: "備品の申請" }, write("申請書", list("申請書", times)), { mail: "棚の案内" }, shelf, write("申請書", list("申請書", times) + "\n確認済み")] }, no);
  const records = [await day(1, 5), await day(2, 2)];
  const visits = (r: TrialRecord) => r.work!.days.find((d) => d.actor === "sato")!.visits;
  const [order, copy] = [...new Set(visits(records[0]).map((v) => v.case))], [first, , back] = visits(records[0]);
  const typed = (key: string) => spentOn(records[0].work!, "sato", [key]).pace.typed_chars;
  assert.deepEqual([typed(order), typed(copy)], [first.pace.typed_chars + back.pace.typed_chars, visits(records[0])[1].pace.typed_chars]);
  const steps = (...spans: { case: string; from: number; to: number }[]) => {
    const rechecks = [1, 2].map((trial) => ({ key: "b1", trial, result: "occurred", facts: records[trial - 1].facts.filter((f) => f.type === "file_created").map((f) => f.id!), reason: "" }));
    const b = { kind: "effort", actor: "sato", title: "申請書へ戻る", text: "", ask: "", count: "書く時間", quotes: [], spans, trial: 1, rechecks };
    return find(records, { ...NONE, burdens: [b] } as unknown as RunJudgement).find((x) => x.title === b.title)!.refs.map((x) => x.steps.length);
  };
  assert.deepEqual(steps(back), [1, 1], "戻った所だけ");
  assert.ok(steps(first, back)[1] > 1, "用件の全部");
});

test("職場の社員は、アドレスの所属で見分ける。決められなければ、全員を社員とみなす", () => {
  const of = (...mails: (string | undefined)[]) => [...staffOf(mails.map((mail, i) => ({ id: `p${i}`, mail })))].join(" ");
  assert.equal(of("a@example.test", "b@guest.example.test", "c@guest.example.test"), "p0", "ほかの所属の親");
  assert.equal(of("a@shop.example.test", "b@shop.example.test", "c@client.example.test", undefined), "p0 p1 p3", "人の一番多い所");
  assert.equal(of("a@shop.example.test", "b@client.example.test"), "p0 p1");
  assert.equal(of(undefined, undefined), "p0 p1");
});

test("課題の「待つ」は、名前の出ている社員 1 人が、その返事を待った分だけ。ほかの人の分も、職場の外の人の分も、返事の後の分も足さない", async () => {
  const place = parseWorld(office({ name: "office", people: [...people, { id: "mori", name: "森", role: "倉庫", goal: "依頼に応える" }, { id: "hayashi", name: "林", role: "取引先", goal: "納期を知る", mail: "hayashi@client.example.test" }] }), parts);
  const say = (to: string, text: string): Move => ({ action: { type: "say", to, text } });
  const waits = (r: TrialRecord, id: string) => r.steps.filter((s) => s.actor === id && (s.action as { type: string }).type === "wait");
  const sentBy = (r: TrialRecord, id: string) => r.steps.find((s) => s.actor === id && ["send_mail", "say"].includes((s.action as { type: string }).type))!.step;
  const wait = (r: TrialRecord, id: string, steps: number[], effect = "detour") => lostIn(r, finding({ steps, effect, evidence: { facts: [], screenshots: [] } }) as unknown as Finding, id).wait;
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) <= 11, `${a} と ${b}`); // 待ちは 10 分ずつ
  const r = await trial([], {
    sato: [send("takahashi", "数の確認", "椅子は何脚ですか。教えてください。"), { mail: "Re: 数の確認" }, write("控え", "10 脚")],
    mori: [send("takahashi", "棚の確認", "棚は何段ですか。教えてください。"), { mail: "Re: 棚の確認" }, write("棚の控え", "3 段")],
    hayashi: [send("takahashi", "納期の確認", "納期はいつですか。教えてください。"), { at: "15:00", ...write("納期の控え", "まだ") }],
    takahashi: [{ at: "10:00", mail: "棚の確認" }, send("mori", "Re: 棚の確認", "3 段です。"), { at: "11:00", mail: "数の確認" }, send("sato", "Re: 数の確認", "10 脚です。"), { at: "12:00", mail: "納期の確認" }, write("当番", "当番")],
  }, 1, place);
  const steps = ["sato", "mori", "hayashi"].map((id) => sentBy(r, id));
  near(wait(r, "sato", steps), 120);
  near(wait(r, "mori", steps), 60);
  const all = find([r], judged({ steps, facts: [], kind: "miscommunication", more: { actor: "takahashi", effect: "detour" } }));
  const first = all.find((i) => i.cluster)!;
  assert.deepEqual([first.cluster, first.actor, first.size], ["c1", "sato", { of: "wait", value: Math.round(wait(r, "sato", steps)), unit: "min" }], "一番長く待った社員の名前と分");
  // 規則が拾った、職場の外の人の待ちも、時間の大きさにしない
  const outside = find([r]).find((i) => i.actor === "hayashi")!;
  assert.deepEqual([outside.title, outside.size, outside.asks.map((a) => a.to)], ["高橋の返事が無く、林が待ったまま終わる", { of: "blocked", value: 1, unit: "trials" }, ["takahashi"]]);
  assert.ok(outside.evidence?.type === "messages" && outside.evidence.wait_min === undefined);

  // 声で返事が来たら、その後の待ちは別の話。答えた声は、頼む形の文があっても頼みごとではない
  const voice = await trial([], {
    sato: [say("高橋", "椅子は何脚ですか。教えてください。"), { at: "15:00", ...write("控え", "10 脚") }],
    takahashi: [{ at: "09:30", ...say("佐藤", "私も分かりません。分かったら教えてください。") }, { at: "15:00", ...write("当番", "当番") }],
  }, 1, place);
  near(wait(voice, "sato", [sentBy(voice, "sato")]), 30);
  assert.equal(wait(voice, "takahashi", [sentBy(voice, "sato"), sentBy(voice, "takahashi")]), 0);
  // 次の手が無い最後の待ちは、待つと決めた分まで
  const last = waits(r, "hayashi")[0], cut = { ...r, steps: r.steps.filter((s) => s.actor !== "hayashi" || s.step <= last.step) };
  near(wait(cut, "hayashi", [sentBy(r, "hayashi")]), 10);
  // ほかの用件の返事だけを待っていた手は、挙げられても数えない
  const two = await trial([{ at: "09:00", to: "sato", subject: "棚の表", body: "棚の表を作ってください。" }, { at: "09:20", to: "sato", subject: "椅子の表", body: "椅子の表を作ってください。" }], {
    sato: [{ mail: "棚の表" }, write("棚の表", "北の棚"), { mail: "椅子の表" }, send("takahashi", "数の確認", "椅子は何脚ですか。教えてください。"), { mail: "Re: 数の確認" }, write("控え", "10 脚")],
    takahashi: [{ at: "10:00", mail: "数の確認" }, send("sato", "Re: 数の確認", "10 脚です。")],
  }, 1, place);
  const table = two.steps.find((s) => s.actor === "sato" && (s.action as { path?: string }).path?.includes("棚の表"))!.step, [w] = waits(two, "sato").filter((s) => s.step > sentBy(two, "sato"));
  assert.equal(wait(two, "sato", [table, w.step]), 0);
  assert.ok(wait(two, "sato", [sentBy(two, "sato"), w.step]) > 0);
  // いくつも頼んであれば、待つ前に最後に頼んだ物の返事を待っている。前に頼んだ物の返事が来ないままでも、その分には入れない
  const both = await trial([], {
    sato: [send("mori", "棚の確認", "棚は何段ですか。教えてください。"), { at: "09:20", ...send("takahashi", "数の確認", "椅子は何脚ですか。教えてください。") }, { mail: "Re: 数の確認" }, write("控え", "10 脚")],
    takahashi: [{ at: "11:00", mail: "数の確認" }, send("sato", "Re: 数の確認", "10 脚です。")],
    mori: [{ at: "15:00", ...write("当番", "当番") }],
  }, 1, place);
  const [shelf, chairs] = both.steps.filter((s) => s.actor === "sato" && (s.action as { type: string }).type === "send_mail");
  near(wait(both, "sato", [shelf.step]), 15);
  near(wait(both, "sato", [chairs.step]), 100);
  assert.deepEqual(find([both]).filter((i) => i.size.of === "wait").map((i) => i.title), ["高橋の返事が来るまで、佐藤の仕事が止まる"]);
  // 同じ人に同じ用件で後から別の指示を出したら、待っているのは後の指示の返事。同じ頼みを送り直しただけなら、前の頼みの返事も待ち続けている
  const again = async (to: string[]) => {
    const x = await trial([{ at: "09:00", to: "sato", subject: "椅子の表", body: "椅子の表を作ってください。" }], {
      sato: [{ mail: "椅子の表" }, send("takahashi", "数の確認", "椅子は何脚ですか。教えてください。"), { at: "10:00", action: { type: "send_mail", to: to.map((id) => `${id}@example.test`), subject: "表の置き場所", body: "表はどこに置きますか。教えてください。" } }, { at: "12:00", ...write("控え", "まだ") }],
      takahashi: [{ at: "15:00", ...write("当番", "当番") }], mori: [{ at: "15:00", ...write("棚の控え", "3 段") }],
    }, 1, place);
    return wait(x, "sato", [sentBy(x, "sato")]);
  };
  near(await again(["takahashi", "mori"]), 60);
  near(await again(["takahashi"]), 180);
  // 声には題が無い。題が無いことだけで、同じ人への別の用件の声を、同じ頼みとはみなさない
  const spoken = await trial([{ at: "09:00", to: "sato", subject: "棚の表", body: "棚の表を作ってください。" }, { at: "10:00", to: "sato", subject: "椅子の表", body: "椅子の表を作ってください。" }], {
    sato: [{ mail: "棚の表" }, say("高橋", "棚は何段ですか。教えてください。"), { mail: "椅子の表" }, say("高橋", "椅子は何脚ですか。教えてください。"), { at: "12:00", ...write("控え", "10 脚") }],
    takahashi: [{ at: "15:00", ...write("当番", "当番") }],
  }, 1, place);
  const [shelves, seats] = spoken.steps.filter((s) => s.actor === "sato" && (s.action as { type: string }).type === "say");
  near(wait(spoken, "sato", [shelves.step]), 60);
  near(wait(spoken, "sato", [seats.step]), 120);
});

test("評価役の課題で失った時間は、その課題が無ければ要らなかった分だけを数え、画面の数字と並べる値を同じ測りから出す", async () => {
  const table = (floor: number) => list("申請書", 5).replaceAll("円", `円（${floor} 階で使う）`);
  const redo = async (second: string) => {
    const r = await trial([ORDER], { sato: [{ mail: "備品の申請" }, write("申請書", table(1)), write("申請書", second)] });
    const steps = r.steps.filter((s) => (s.action as { type: string }).type === "write_file").map((s) => s.step);
    return { r, steps, typed: steps.map((n) => r.steps.find((s) => s.step === n)!.pace!.type / 60_000) };
  };
  const lost = (r: TrialRecord, steps: number[], more: object = {}) => lostIn(r, finding({ steps, evidence: { facts: [], screenshots: [] }, ...more }) as unknown as Finding, "sato");
  const { r, steps, typed } = await redo(table(2));
  assert.ok(typed[0] >= 10 && typed[1] >= 10, String(typed));
  assert.deepEqual(lost(r, [steps[0]]), { wait: 0, type: 0, copy: 0, find: 0 }, "はじめに書いた時間は、間違えなくても要る");
  assert.ok(Math.abs(lost(r, steps).type - typed[1]) < 1, "全部の行を書き直したら、書き直した方の時間");
  assert.equal(lost(r, [steps[1]], { effect: "minor" }).type, 0, "小さな引っかかりの手が、たまたま書き直しだった");
  assert.ok(lost(r, steps, { effect: "minor" }).type > 0, "挙げた物どうしの書き直し");
  const more = await redo(`${table(1)}\n${table(3).replaceAll("品目", "追加")}`);
  assert.equal(lost(more.r, more.steps).type, 0, "書き足しただけ");

  const both = await trial([ORDER], { sato: [{ mail: "備品の申請" }, write("申請書", list("申請書", 5)), write("台帳", list("台帳", 5))] });
  const [first, second] = both.steps.filter((s) => (s.action as { type: string }).type === "write_file").map((s) => s.step);
  const twice = { work_process_kind: "duplicate_or_rework" };
  assert.deepEqual([lost(both, [first], twice).copy, lost(both, [second]).copy], [0, 0]);
  assert.ok(lost(both, [first, second], twice).copy >= 10, "もう一度書いた方だけ");

  const shown = (steps: number[], effect: string) => find([r], judged({ steps, facts: [], kind: "miscommunication", more: { effect } })).find((i) => i.cluster)!.size;
  assert.deepEqual(shown(steps, "detour"), { of: "type", value: Math.round(lost(r, steps).type), unit: "min" });
  assert.deepEqual(shown([steps[0]], "detour"), { of: "blocked", value: 1, unit: "trials" }, "測れなければ、時間を言わない");
  // 起きた割合が同じなら、測れた時間・目的に届かなかったか間違いが残った・間違えただけ、の順
  const j = judged({ steps, facts: [], kind: "miscommunication" });
  const [cluster] = j.clusters;
  const one = (id: string, effect: string, steps: number[], kind: string) => {
    j.trials[0].findings.push(finding({ actor: "sato", cause: "work_process", work_process_kind: kind, effect, steps, evidence: { facts: [], screenshots: [] } }) as unknown as Finding);
    return { ...cluster, id, title: id, members: [{ trial: 1, index: j.trials[0].findings.length - 1 }], trials: [1] };
  };
  const read = r.steps.find((s) => s.actor === "sato")!.step;
  j.clusters = [one("間違い", "detour", [steps[0]], "miscommunication"), one("届かない", "goal_not_reached", [read], "miscommunication"), one("残った", "left_wrong", [steps[0]], "miscommunication"), { ...cluster, id: "書き直し", title: "書き直し" }];
  const all = find([r], j);
  assert.deepEqual(all.map((i) => i.cluster), ["書き直し", "届かない", "残った", "間違い"]);
  assert.equal(all[2].weight, all[1].weight);
  assert.deepEqual(all[2].size, { of: "blocked", value: 1, unit: "trials" }, "はじめに書いた時間は、間違いが残っても数えない");
  assert.ok(Math.abs(all[3].weight! * lost(r, steps).type - 1) < 0.01, "棒の長さも、同じ値から");
});

test("AI が 1 日を見て挙げた負担は、測った量を大きさにして課題にする。同じ量をもう挙げていれば、説明だけ添える", async () => {
  const r = await trial([ORDER], { sato: [{ mail: "備品の申請" }, write("申請書", list("申請書", 5)), write("台帳", list("台帳", 5))] });
  const said = { title: "同じ品目を打ち直している", text: "sato が 6 つの品目を台帳にもう一度打つ。", kind: "手間", quotes: ["台帳にも書いてください"], lines: [1], count: "書く時間", ask: "台帳は、月に何回書きますか" };
  const prompts: string[] = [];
  const ask = async (...burdens: object[]) => {
    const llm = new ScriptedProvider({ "burden-find": [(q) => (prompts.push(q.prompt), { burdens })] });
    const found = await findBurdens([r.work!], llm, () => {});
    return find([r], { ...NONE, burdens: found.map(({ work, ...b }) => ({ ...b, trial: r.trial })) });
  };
  const [own] = find([r]);
  const issues = await ask(said, { ...said, title: "中身に無い引用", quotes: ["倉庫まで取りに行く"] }, { ...said, title: "並びに無い番号", lines: [99] });
  assert.match(prompts[0], /- \[1\] 09:0\d–/);
  // 何を何時に開き、書いたかも、並びに付ける
  assert.match(prompts[0], /手: 09:0\d read_mail 「備品の申請」、09:\d\d write_file \S*申請書\S*（\d+ 文字）、09:\d\d write_file \S*台帳/);
  assert.deepEqual(issues.map((i) => i.title).sort(), [own.title, said.title].sort());
  const added = issues.find((i) => i.title === said.title)!;
  assert.deepEqual([added.kind, added.actor, added.work, added.size.of, added.note?.text, added.trials], ["effort", "sato", "備品の申請", "type", "佐藤 が 6 つの品目を台帳にもう一度打つ。", [1]]);
  assert.ok(added.size.value > own.size.value && added.refs[0].steps.length >= 2);
  // 絵には、AI が挙げた引用そのものを出し、その仕事で書いた物は名前だけを添える
  assert.ok(added.evidence?.type === "docs");
  assert.deepEqual(added.evidence.sources, [{ title: "備品の申請", place: "mail", fields: [{ text: "台帳にも書いてください" }] }]);
  assert.deepEqual(added.evidence.outputs.map((o) => [o.doc.title, o.doc.fields]), [["申請書", []], ["台帳", []]]);
  const weights = issues.map((i) => i.weight!);
  assert.ok(weights[0] === 1 && weights.every((w) => w > 0 && w <= 1), `挙げた負担も、並べるのに使った値を持つ: ${weights}`);
  assert.deepEqual(added.asks, [{ to: "sato", text: said.ask }]);
  // 写す時間は、規則がもう挙げている
  assert.deepEqual((await ask({ ...said, count: "見て写す時間" })).map((i) => [i.title, i.note?.text]), [[own.title, `${said.title}。佐藤 が 6 つの品目を台帳にもう一度打つ。`]]);
  await assert.rejects(ask({ ...said, quotes: ["倉庫まで取りに行く"] }), /使える返事がありません/);
  // ほかの回は、同じ用件で同じ量が半分以上出ていれば数える。疲れは、半分より多くの回で起きたものだけ
  const wrote = (no: number, times: number) => trial([ORDER], { sato: [{ mail: "備品の申請" }, write("申請書", list("申請書", times))] }, no);
  const records = [await wrote(1, 5), await wrote(2, 4), await wrote(3, 1), await wrote(4, 1)];
  const [found] = await findBurdens([records[0].work!], new ScriptedProvider({ "burden-find": [{ burdens: [said] }] }), () => {});
  // 数えた量は、見せた 1 日と同じ回の物。ほかの回と合わせた値は渡さない
  const asked: string[] = [], works = records.map((r) => r.work!);
  await findBurdens(works, new ScriptedProvider({ "burden-find": [(q) => (asked.push(q.prompt), { burdens: [] })] }), () => {});
  const alone = countText(countBurden([works[dayOf(works).work]]));
  assert.ok(asked[0].endsWith(`数えた量（佐藤）: ${alone}`));
  assert.notEqual(countText(countBurden(works)), alone);
  // 何人もいれば、全員を足さず、人ごとに分ける
  const both = await trial([ORDER], { takahashi: [write("控え", list("控え", 2))], sato: [{ mail: "備品の申請" }, write("申請書", list("申請書", 5))] });
  const typed = (text: string) => [...text.matchAll(/数えた量（(.+?)）: .*?書く時間 ([0-9.]+) 分/g)].map((m) => [m[1], Number(m[2])] as const);
  const each = typed(countLines(both.work!)), total = countBurden([both.work!]).find((c) => c.of === "type")!.value;
  assert.deepEqual(each.map(([who]) => who).sort(), ["佐藤", "高橋"].sort());
  assert.ok(each.every(([, min]) => min < total) && Math.abs(each.reduce((n, [, min]) => n + min, 0) - total) < 0.2);
  const over = (kind: "effort" | "strain") => find(records, { ...NONE, burdens: [{ ...found, kind, trial: 1 }] }).filter((i) => i.title === said.title).map((i) => i.trials);
  assert.deepEqual([over("effort"), over("strain")], [[[1, 2]], []]);
  // もう挙げた課題が、その回を挙げていなければ、その回の話を添えない（並ぶ根拠は、ほかの回の物になる）
  const twice = (no: number, times: number) => trial([ORDER], { sato: [{ mail: "備品の申請" }, write("申請書", list("申請書", 5)), write("台帳", list("台帳", times))] }, no);
  const pair = [await twice(1, 5), await wrote(2, 5)];
  const [copied] = await findBurdens([pair[0].work!], new ScriptedProvider({ "burden-find": [{ burdens: [{ ...said, count: "見て写す時間" }] }] }), () => {});
  const notes = (no: number) => find(pair, { ...NONE, burdens: [{ ...copied, trial: no }] }).map((i) => [i.title, i.trials, i.note?.trial]);
  assert.deepEqual([notes(1), notes(2)], [[[own.title, [1], 1]], [[own.title, [1], undefined]]]);
  // 見直しがあれば、起きた回は見直しの結果だけで決める。量の少ない回も数え、起きていない回・場面の無い回は量があっても数えない
  const facts = (no: number) => [records[no - 1].facts.find((f) => f.type === "file_created")!.id!];
  const seen = (...results: string[]) => ({ ...NONE, burdens: [{ ...found, trial: 1, rechecks: results.map((result, i) => ({ key: "b1", trial: i + 1, result, facts: facts(i + 1), reason: "" })) }] }) as unknown as RunJudgement;
  const told = (j: RunJudgement) => find(records, j).filter((i) => i.title === said.title).map((i) => [i.trials, i.n, i.note?.trial, i.refs.map((x) => x.facts.length)]);
  assert.deepEqual(told(seen("occurred", "not_occurred", "occurred", "not_reached")), [[[1, 3], 3, 1, [1, 1]]]);
  assert.deepEqual(told(seen("not_occurred", "occurred", "occurred", "occurred")), [[[2, 3, 4], 4, undefined, [1, 1, 1]]], "挙がった回で起きていなければ、その回の説明は出さない");
  assert.deepEqual(told(seen("not_occurred", "not_occurred", "not_occurred", "not_occurred")), []);
  // 大きさと根拠は、挙がった回ではなく、大きさが真ん中の回のもの。説明は、挙がった回の話のまま
  const sized = (...results: string[]) => find(records, seen(...results)).filter((i) => i.title === said.title).map((i) => [i.size.value, i.evidence && "trial" in i.evidence && i.evidence.trial, i.note?.trial])[0];
  const [all, most, mid] = [sized("occurred", "occurred", "occurred", "not_reached"), sized("occurred", "not_occurred", "not_occurred", "not_occurred"), sized("not_occurred", "occurred", "not_occurred", "not_occurred")];
  assert.ok(Number(most[0]) > Number(mid[0]), `${most[0]} > ${mid[0]}`);
  assert.deepEqual(all, [mid[0], 2, 1]);
  // 引用が席を離れてした仕事の名前なら、書類にせず、時刻の順に並べる。書き終えた時刻に始まれば、書いた物の後
  const [day] = records;
  const { t } = day.trace.productions.find((p) => p.place.kind === "file")!;
  day.facts.push({ id: "f9999", type: "work_time", actor: "sato", t, start: formatClock(t), minutes: 20, name: "棚の品を数える" } as unknown as (typeof day.facts)[number]);
  const { evidence } = find([day], { ...NONE, burdens: [{ ...found, trial: 1, quotes: ["棚の品を数える", ITEMS[0], ...said.quotes] }] }).find((i) => i.title === said.title)!;
  assert.ok(evidence?.type === "messages");
  assert.deepEqual(evidence.list.map((m) => ["own" in m ? m.act : m.from, "text" in m && m.text]), [["受付の森", "台帳にも書いてください"], ["type", ITEMS[0]], ["away", "棚の品を数える"]]);
});

test("書き写す手間の元は、写す前にその人が開いて、中身を写した物だけ。頼まれただけのメールは元にしない", async () => {
  const src = list("棚の品", 5);
  const r = await trial([{ ...ORDER, body: "/mnt/shared/棚の品.txt を見て、申請書を作ってください。" }], {
    takahashi: [write("棚の品", src), write("当番の表", "佐藤 月曜")],
    sato: [{ mail: "備品の申請", at: "10:00" }, { action: { type: "read_file", path: "/mnt/shared/棚の品.txt" } }, { action: { type: "read_file", path: "/mnt/shared/当番の表.txt" } }, write("申請書", src.replace("棚の品", "申請"))],
  });
  const said = { title: "品目を書き写す", text: "品目を写す。", kind: "手間", quotes: ["申請書を作ってください"], lines: [1], count: "見て写す時間", ask: "何回写しますか" };
  const [b] = await findBurdens([r.work!], new ScriptedProvider({ "burden-find": [{ burdens: [said] }] }), () => {});
  const { evidence } = find([r], { ...NONE, burdens: [{ ...b, actor: "sato", trial: 1 }] }).find((i) => i.title === said.title)!;
  assert.ok(evidence?.type === "docs");
  assert.deepEqual([evidence.sources.map((d) => d.title), evidence.outputs.map((o) => o.doc.title)], [["棚の品"], ["申請書"]]);
  assert.ok(evidence.sources[0].fields.every((f) => src.includes(f.text)));
});

test("自分で作った書類も、開き直して別の物へ写したら、書き写す手間の元にする", async () => {
  const src = list("棚の品", 5), read = (file: string): Move => ({ action: { type: "read_file", path: `/mnt/shared/${file}.txt` } });
  const r = await trial([{ ...ORDER, body: "/mnt/shared/棚の品.txt から仕分けの表を作り、引き継ぎを書いてください。" }], {
    takahashi: [write("棚の品", src)],
    sato: [{ mail: "備品の申請", at: "10:00" }, write("きょうの順番", "仕分けの表を作ってから、引き継ぎを書く。"), read("棚の品"), write("仕分けの表", ITEMS.map((x, i) => `${x} → ${i % 2 ? "閲覧室の右の棚" : "書庫の奥の棚"}`).join("\n")), read("仕分けの表"), write("引き継ぎ", ITEMS.map((x, i) => `${x} → ${i % 2 ? "閲覧室の右の棚" : "書庫の奥の棚"}`).reverse().join("\n"))],
  });
  const wrote = r.steps.filter((s) => (s.action as { path?: string } | null)?.path?.endsWith("引き継ぎ.txt")).map((s) => s.step);
  assert.deepEqual(copiedDocs(r, "sato", wrote)?.sources.map((d) => d.title), ["仕分けの表"]);
  assert.deepEqual(copiedDocs(r, "sato", r.steps.map((s) => s.step))?.outputs.map((o) => o.doc.title), ["引き継ぎ"], "元を開く前に書いた物と、絵に出さない元から写した物は並べない");
});

test("書いた物の中身の話は、引用が無ければ、元の資料と書いた物の名前だけを根拠にする。社員でない人が挙がっていれば、手を動かした社員が困る人になる", async () => {
  const src = "品目 / 数 / 置き場\n折りたたみ椅子 / 10 脚 / 倉庫\n油性ペン / 20 本 / 棚\n来客用のカップ / 6 個 / 給湯室";
  const r = await trial([{ ...ORDER, body: `次の一覧を台帳に写してください。\n${src}` }], { sato: [{ mail: "備品の申請" }, write("台帳", "品目と数\n折りたたみ椅子 10 脚\n来客用のカップ 6 個")] });
  const steps = r.steps.filter((s) => ["read_mail", "write_file"].includes((s.action as { type: string }).type)).map((s) => s.step);
  const one = (observed: string, more: object = {}) => find([r], judged({ steps, facts: [], kind: "duplicate_or_rework", asks: [{ to: "desk", text: "desk は、台帳をいつ見ますか" }, { to: "sato@example.test", text: "台帳は sato が直しますか" }], more: { effect: "minor", actor: "desk", observed, ...more } })).find((i) => i.cluster)!;
  const i = one("台帳に油性ペンの行が無い。");
  // 書き落としは手間ではない。繰り返しが記録に無く、回り道もしていない
  assert.deepEqual([i.kind, i.actor, i.work, i.size], ["gap", "sato", "備品の申請", { of: "blocked", value: 1, unit: "trials" }]);
  assert.equal(one("台帳に油性ペンの行が無い。", { effect: "detour" }).kind, "effort");
  // 同じ中身の物を 2 つ書いた中での間違いは、書き写しの手間と 1 件にしない。同じ物を書き直していれば手間
  const kinds = async (...docs: string[]) => {
    const t = await trial([ORDER], { sato: [{ mail: "備品の申請" }, ...docs.map((x) => write(x, list(x, 5)))] });
    return find([t], judged({ steps: t.steps.map((s) => s.step), facts: [], kind: "duplicate_or_rework", more: { effect: "minor" } })).filter((x) => x.cluster).map((x) => x.kind);
  };
  assert.deepEqual([await kinds("申請書", "台帳"), await kinds("申請書", "申請書")], [["gap"], ["effort"]]);
  assert.deepEqual(i.asks, [{ to: "受付の森", text: "受付の森 は、台帳をいつ見ますか" }, { to: "sato", text: "台帳は 佐藤 が直しますか" }]);
  assert.ok(i.evidence?.type === "docs");
  assert.deepEqual([i.evidence.sources.map((d) => d.title), i.evidence.outputs.map((o) => o.doc.title)], [["備品の申請"], ["台帳"]]);
  assert.deepEqual([...i.evidence.sources, ...i.evidence.outputs.map((o) => o.doc)].flatMap((d) => d.fields), []);
  // 書いた後に開いた物は、元にしない
  const late = await trial([ORDER, { ...ORDER, at: "10:00", subject: "数の一覧", body: src }], { sato: [{ mail: "備品の申請" }, write("台帳", "品目と数\n折りたたみ椅子 10 脚\n来客用のカップ 6 個"), { at: "10:10", mail: "数の一覧" }] });
  const after = find([late], judged({ steps: late.steps.map((s) => s.step), facts: [], kind: "duplicate_or_rework", more: { observed: "台帳に油性ペンの行が無い。" } })).find((x) => x.cluster)!.evidence;
  assert.ok(after?.type === "docs" && !after.sources.some((d) => d.title === "数の一覧"));
});

test("根拠の絵に出すのは、評価役が写した文のうち、記録と 1 字ずつ合うものだけ。「無い」は、名指しされた言葉が本当に無いときだけ", async () => {
  const src = "折りたたみ椅子 / 10 脚 / 倉庫\n油性ペン / 20 本 / 棚";
  const day = (no: number) => trial([{ ...ORDER, body: `次の一覧を台帳に写してください。\n${src}` }], { sato: [{ mail: "備品の申請" }, write("台帳", "品目と数\n折りたたみ椅子 10 脚"), send("takahashi", "台帳の確認", "台帳を書きました。確認をお願いします。")] }, no);
  const records = [await day(1), await day(2)];
  const [read, wrote, sent] = ["read_mail", "write_file", "send_mail"].map((type) => {
    const { step } = records[0].steps.find((s) => (s.action as { type: string }).type === type)!;
    return records[0].facts.find((f) => f.step === step)!.id!;
  });
  const shown = (...runs: object[][]) => {
    const j = judged({ steps: [], facts: [wrote], kind: "miscommunication", more: { effect: "detour" } });
    const [f] = j.trials[0].findings;
    j.trials = runs.map((shows, i) => ({ ...j.trials[0], trial: i + 1, findings: [{ ...f, evidence: { ...f.evidence, shows } }] })) as unknown as RunJudgement["trials"];
    Object.assign(j.clusters[0], { members: runs.map((_, i) => ({ trial: i + 1, index: 0 })), trials: runs.map((_, i) => i + 1), n: runs.length });
    const e = find(records.slice(0, runs.length), j).find((i) => i.cluster)!.evidence;
    if (e?.type === "docs") return [e.trial, ...[...e.sources, ...e.outputs.map((o) => o.doc)].map((d) => [d.title, ...(d.lacks ?? []), ...d.fields.map((x) => x.text)])];
    return e?.type === "messages" ? [e.trial, ...e.list.map((m) => ("text" in m ? m.text : ""))] : null;
  };
  const asks = { fact: read, quote: "油性ペン / 20 本" };
  assert.deepEqual(shown([asks, { fact: wrote, lacks: "油性ペン", quote: "" }]), [1, ["備品の申請", "油性ペン / 20 本"], ["台帳", { of: "word", word: "油性ペン" }]]);
  // 食い違いは、両方の文。空白と改行の違いは見ず、記録の字のまま出す
  assert.deepEqual(shown([{ fact: read, quote: "折りたたみ椅子/10脚/倉庫" }, { fact: wrote, quote: "折りたたみ椅子 10 脚" }]), [1, ["備品の申請", "折りたたみ椅子 / 10 脚 / 倉庫"], ["台帳", "折りたたみ椅子 10 脚"]]);
  // 言い換え・書いてある物の「無い」・ほかの引用に出てこない言葉の「無い」は、出さない
  for (const wrong of [{ fact: read, quote: "油性ペンを 20 本" }, { fact: wrote, quote: "", lacks: "折りたたみ椅子" }, { fact: wrote, quote: "", lacks: "名札" }])
    assert.deepEqual(shown([asks, wrong]), shown([asks]), JSON.stringify(wrong));
  assert.deepEqual(shown([{ fact: read, quote: "油性ペンを 20 本" }]), [1, ["備品の申請"], ["台帳"]], "使える引用が無ければ、名前だけ");
  // 指した行が違っても、文が記録にあれば、書いてある物の名前で出す
  assert.deepEqual(shown([{ fact: sent, quote: "品目と数" }]), [1, ["台帳", "品目と数"]]);
  assert.deepEqual(shown([{ fact: sent, quote: "確認をお願いします" }]), [1, "確認をお願いします"], "連絡だけなら、やり取りの形");
  // 引用が全部合った回から取る
  assert.deepEqual(shown([asks, { fact: wrote, quote: "品目の数" }], [asks]), [2, "油性ペン / 20 本"]);
});

test("しなかったことは、記録に 1 つも無いと確かめられたときだけ、その物に、文とは別の欄で付ける", async () => {
  const open = (file: string): Move => ({ action: { type: "read_file", path: `/mnt/shared/${file}.txt` } });
  const lines = (r: TrialRecord, ...shows: object[]) => { const { found, missed } = quotedIn(r, shows.map((s) => ({ fact: "", quote: "", ...s }))); return [...found.map((q) => [r.title(q.place), ...(q.lacks ?? []), ...q.lines.map((l) => l.text)]), missed]; };
  const unopened = (more: object = {}) => ({ of: "open", who: "sato", ...more }), unsent = (from: string, to: string, more: object = {}) => ({ of: "send", from, to, ...more });
  const factOf = (r: TrialRecord, title: string) => r.trace.productions.find((p) => p.status === "committed" && r.title(p.place) === title)!.source.facts[0];
  const no = (who: string, to: string, more: object = {}) => ({ undone: { who, did: "open", to, ...more } });
  const order = { ...ORDER, body: "/mnt/shared/単価.txt と /mnt/shared/去年の表.txt を開いて、申請書を作ってください。" };
  const price = write("単価", "椅子 4700 円"), wait = { at: "10:00" };
  const day = (...sato: Move[]) => trial([order], { takahashi: [price], sato: [{ mail: "備品の申請", ...wait }, ...sato] });
  const never = await day(write("申請書", "椅子 4900 円"), write("控え", "椅子 1 脚"));
  assert.deepEqual(lines(never, no("sato", "/mnt/shared/単価.txt")), [["単価", unopened()], 0]);
  assert.deepEqual(lines(never, no("sato", "/mnt/shared/去年の表.txt")), [["去年の表", unopened()], 0], "誰も触れていない書類は、場所の書いてある連絡から取る");
  assert.deepEqual(lines(never, no("sato", "単価"), { quote: "椅子 4700 円", key: "4700" }), [["単価", unopened(), "椅子 4700 円"], 0]);
  // 自分で書いた物は、書いた後のこと。書いたきりで仕事が終わった物は、開かなかったうちに入れない
  assert.deepEqual(lines(never, no("sato", "申請書")), [["申請書", unopened({ after: "write" })], 0]);
  assert.deepEqual(lines(never, no("sato", "控え")), [1]);
  // 開いたもの・記録に無い書類・居ない人・開いたメールは、出さない
  assert.deepEqual(lines(await day(open("単価"), write("申請書", "椅子 4700 円")), no("sato", "単価")), [1]);
  assert.deepEqual(lines(never, no("sato", "おととしの表"), no("watanabe", "単価"), no("desk@example.org", "単価"), no("sato", "備品の申請")), [4]);
  // 書いた後に開いたなら、書く前のことだけを言う
  const late = await day(write("申請書", "椅子 4900 円"), open("単価"), write("控え", "椅子 1 脚")), before = factOf(late, "申請書");
  assert.deepEqual(lines(late, no("sato", "単価")), [1]);
  assert.deepEqual(lines(late, no("sato", "単価", { before })), [["単価", unopened({ before: "申請書" })], 0]);
  assert.deepEqual(lines(late, no("sato", "単価", { before: factOf(late, "控え") })), [1]);
  // 自分で書いた物を後で開いていれば、また書き直していても、開いていないとは言わない。言えるのは、名指しされた物を書くまでのことだけ
  const own = await day(write("申請書", "椅子 4900 円"), write("控え", "椅子 1 脚"), open("申請書"), write("申請書", "椅子 4700 円"), write("送り状", "椅子"), write("まとめ", "済み"));
  assert.deepEqual(lines(own, no("sato", "申請書")), [1]);
  assert.deepEqual(lines(own, no("sato", "申請書", { before: factOf(own, "控え") })), [["申請書", unopened({ after: "write", before: "控え" })], 0]);
  assert.deepEqual(lines(own, no("sato", "申請書", { before: factOf(own, "まとめ") })), [["申請書", unopened({ after: "rewrite", before: "まとめ" })], 0]);
  // 途中で終わった記録と、観察の欠けた記録では、終わりまでしなかったとは言わない
  const stopped = { ...never, facts: never.facts.map((f) => (f.type === "run_finished" ? { ...f, reason: "max_steps" } : f)) };
  assert.deepEqual(lines(stopped, no("sato", "単価")), [1]);
  assert.deepEqual(lines({ ...never, trace: { ...never.trace, gaps: [{ actor: "sato", from: 0, to: Infinity, what: "omitted" }] } }, no("sato", "単価")), [1]);

  const talk = await trial([{ ...ORDER, body: "申請書の納期を高橋に知らせてください。" }], { sato: [{ mail: "備品の申請" }, write("申請書", "納期: 金曜"), send("takahashi", "申請書", "申請書を置きました。")], takahashi: [] });
  const fact = factOf(talk, "申請書"), due = { fact, quote: "納期: 金曜" }, sent = (who: string, to: string, more: object = {}) => ({ fact, undone: { who, did: "send", to, ...more } });
  assert.deepEqual(lines(talk, sent("takahashi", "sato")), [["申請書", unsent("takahashi", "sato")], 0]);
  assert.deepEqual(lines(talk, due, sent("sato", "takahashi")), [["申請書", "納期: 金曜"], 1], "ほかの用件でも、連絡があれば「無い」と言わない");
  assert.deepEqual(lines(talk, due, sent("sato", "takahashi", { about: "納期" })), [["申請書", unsent("sato", "takahashi", { word: "納期", both: true }), "納期: 金曜"], 0]);
  // 相手からの連絡にはあったか、相手からの連絡を数えられないときは、名指しした向きのことだけを言う
  const told = await trial([{ ...ORDER, body: "申請書の納期を高橋に知らせてください。" }], { sato: [{ mail: "備品の申請" }, write("申請書", "納期: 金曜"), send("takahashi", "申請書", "申請書を置きました。")], takahashi: [{ mail: "申請書" }, send("sato", "Re: 申請書", "納期はいつですか。")] });
  assert.deepEqual(lines(told, { fact: factOf(told, "申請書"), quote: "納期: 金曜" }, { fact: factOf(told, "申請書"), undone: { who: "sato", did: "send", to: "takahashi", about: "納期" } }), [["申請書", unsent("sato", "takahashi", { word: "納期" }), "納期: 金曜"], 0]);
  assert.deepEqual(lines({ ...talk, trace: { ...talk.trace, gaps: [{ actor: "takahashi", from: 0, to: Infinity, what: "omitted" }] } }, due, sent("sato", "takahashi", { about: "納期" })), [["申請書", unsent("sato", "takahashi", { word: "納期" }), "納期: 金曜"], 0]);
  assert.deepEqual(lines(talk, due, sent("sato", "takahashi", { about: "申請書" }), sent("sato", "takahashi", { about: "合計" })), [["申請書", "納期: 金曜"], 2]);
  assert.deepEqual(lines(talk, due, sent("sato", "takahashi", { before: fact })), [["申請書", unsent("sato", "takahashi", { before: "申請書" }), "納期: 金曜"], 0]);
  // 1 つの事実が、見た連絡と書いた物の両方を指していれば、引用で決まった物に付ける
  const seen = talk.trace.exposures.find((e) => e.actor === "sato" && e.place.kind === "mail")!.source.facts[0];
  const both = { ...talk, trace: { ...talk.trace, productions: talk.trace.productions.map((p) => (p.source.facts.includes(fact) ? { ...p, source: { ...p.source, facts: [...p.source.facts, seen] } } : p)) } };
  const silent = { ...sent("takahashi", "sato"), fact: seen };
  assert.deepEqual(lines(both, { ...due, fact: seen }, silent), [["申請書", unsent("takahashi", "sato"), "納期: 金曜"], 0]);
  assert.deepEqual(lines(both, silent), [["備品の申請", unsent("takahashi", "sato")], 0]);
  // やり取りの形でも、連絡の文には混ぜない。文の引用が無ければ、連絡の題だけ
  const [note] = talkOf(both, quotedIn(both, [{ quote: "", fact: seen, undone: { who: "takahashi", did: "send", to: "sato" } }]).found)!.list;
  assert.deepEqual(["text" in note && note.text, note.lacks], ["備品の申請", [unsent("takahashi", "sato")]]);
  // 席を離れた仕事に相手の名前があれば、そこで伝えたかもしれない
  const call = { ...talk, facts: [...talk.facts, { ...talk.facts[0], id: "f9999", type: "work_time", actor: "takahashi", name: "佐藤に電話する" }] } as TrialRecord;
  assert.deepEqual(lines(call, sent("takahashi", "sato")), [1]);
});

test("決め手の言葉の位置は、記録から切り出した文の中の位置で持つ。引用に無い言葉には、印を付けない", async () => {
  const r = await trial([ORDER], { sato: [send("takahashi", "日取り", "候補は次の日です。\n11 月 6 日（金）14:00")] });
  const at = (key: string) => { const m = talkOf(r, quotedIn(r, [{ fact: "", quote: "候補は次の日です。11月6日（金）", key }, { fact: "", quote: "備品の申請書を作って" }]).found)!.list.find((x) => x.text.startsWith("候補"))!; return [m.text, m.words?.map(([a, b]) => m.text.slice(a, b))]; };
  assert.deepEqual(at("11月6日"), ["候補は次の日です。\n11 月 6 日（金）", ["11 月 6 日"]]);
  assert.deepEqual(at("7 日"), ["候補は次の日です。\n11 月 6 日（金）", undefined]);
});

test("書いた物が連絡だけの絵は、後から返事をした人ではなく、課題の人が書いた物にする", async () => {
  const r = await trial([], {
    sato: [send("takahashi", "日取りの伺い", "5 日の 14 時はいかがですか。")],
    takahashi: [{ mail: "日取りの伺い" }, send("sato", "Re: 日取りの伺い", "5 日は出られません。")],
  });
  const { found } = quotedIn(r, ["5 日の 14 時はいかがですか。", "5 日は出られません。"].map((quote) => ({ fact: "", quote })));
  const by = (who?: string) => { const e = sheetsOf(r, found, who); return [e.actor, e.outputs.map((o) => o.doc.fields[0].text)]; };
  assert.deepEqual(by("sato"), ["sato", ["5 日の 14 時はいかがですか。"]]);
  assert.deepEqual(by(), ["takahashi", ["5 日は出られません。"]]);
});

test("絵の元は、書く前にその人が見た物だけ。後で見た物や、見ていない物が引用にあれば、時刻の順に並べる。見ただけの元しか無ければ、写したとは言わない", async () => {
  const r = await trial([ORDER, { ...ORDER, at: "15:00", subject: "台帳の決まり", body: "台帳は部署ごとに分けてください。" }], {
    sato: [{ mail: "備品の申請" }, write("申請書", list("申請書", 3)), { mail: "台帳の決まり" }, write("台帳", list("台帳", 3))],
  });
  const draw = (...quotes: string[]) => {
    const e = pictureOf(r, quotedIn(r, quotes.map((quote) => ({ fact: "", quote }))).found, "sato");
    return e.type === "docs" ? [e.sources.map((d) => d.title), e.outputs.map((o) => [o.doc.title, o.act])] : e.list.map((m) => m.text);
  };
  const item = `品目: ${ITEMS[0]}`;
  assert.deepEqual(draw("備品の申請書を作って", item), [["備品の申請"], [["申請書", "type"]]]);
  assert.deepEqual(draw(item, "台帳は部署ごとに分けてください。"), [item, "台帳は部署ごとに分けてください。"]);
  // 前に見た物でも、書いた後に足された文は、元ではない
  const shelf = list("棚の品", 2), added = "北の棚は 3 月に入れ替えます。";
  const later = await trial([ORDER, { ...ORDER, at: "15:00", to: "takahashi", subject: "棚の入れ替え", body: "棚の品に書き足してください。" }], {
    takahashi: [write("棚の品", shelf), { mail: "棚の入れ替え" }, write("棚の品", [shelf, added].join("\n"))],
    sato: [{ mail: "備品の申請", at: "10:00" }, { action: { type: "read_file", path: "/mnt/shared/棚の品.txt" } }, write("申請書", list("申請書", 2))],
  });
  const type = (quote: string) => pictureOf(later, quotedIn(later, [quote, `申請書\n${item}`].map((q) => ({ fact: "", quote: q }))).found, "sato").type;
  assert.deepEqual([type(`棚の品\n${item}`), type(added)], ["docs", "messages"]);
});

test("写した物でも、絵に出す文が元に無い文なら、写したとは言わない", async () => {
  const src = list("棚の品", 2), own = "届いた物は総務の倉庫へ運んでもらう予定なので、置き場所を先に空けておく。";
  const r = await trial([{ ...ORDER, body: "/mnt/shared/棚の品.txt を見て、申請書を作ってください。" }], {
    takahashi: [write("棚の品", src)],
    sato: [{ mail: "備品の申請", at: "10:00" }, { action: { type: "read_file", path: "/mnt/shared/棚の品.txt" } }, write("申請書", `${src.replace("棚の品", "申請")}\n${own}`)],
  });
  const act = (quote: string) => {
    const e = pictureOf(r, quotedIn(r, [`棚の品\n品目: ${ITEMS[0]}`, quote].map((q) => ({ fact: "", quote: q }))).found, "sato");
    return e.type === "docs" ? e.outputs.map((o) => [o.doc.title, o.act]) : [];
  };
  assert.deepEqual([act(`申請\n品目: ${ITEMS[0]}`), act(own)], [[["申請書", "copy"]], [["申請書", "type"]]]);
});

test("大きさは、挙がった回だけでなく、起きたと数えた回の全部で測る。まとまりも、規則で拾った課題も同じ", async () => {
  // 回が進むほど、書き直しが長い。評価役が挙げたのは 1 回目だけで、ほかは見直しで起きたと分かった
  const table = (rows: number, floor: number) => list("申請書", rows).replaceAll("円", `円（${floor} 階で使う）`);
  const redo = (no: number, rows: number) => trial([ORDER], { sato: [{ mail: "備品の申請" }, write("申請書", table(rows, 1)), write("申請書", table(rows, 2))] }, no);
  const records = [await redo(1, 3), await redo(2, 5), await redo(3, 7)];
  const wrote = records.map((r) => r.steps.filter((s) => (s.action as { type: string }).type === "write_file").map((s) => s.step));
  const typed = records.map((r, i) => Math.round(lostIn(r, finding({ steps: wrote[i], evidence: { facts: [], screenshots: [] } }) as unknown as Finding, "sato").type));
  assert.ok(typed[0] < typed[1] && typed[1] < typed[2], String(typed));
  const j = judged({ steps: wrote[0], facts: [], kind: "miscommunication" });
  const facts = (i: number) => records[i].facts.filter((f) => f.type.startsWith("file_") && f.actor === "sato").map((f) => f.id!);
  Object.assign(j.clusters[0], { trials: [1, 2, 3], k: 3, n: 3, rechecks: [1, 2].map((i) => ({ trial: i + 1, key: "c1", result: "occurred", facts: facts(i), reason: "" })) });
  const [i] = find(records, j).filter((x) => x.cluster);
  assert.deepEqual([i.trials, i.size], [[1, 2, 3], { of: "type", value: typed[1], unit: "min" }]);
  // 規則は 30 分以上の待ちだけを拾う。短い待ちも、見直しで起きたと分かれば大きさに入れる
  const waits = [await waiting("11:00"), await waiting("09:20")].map((r, n) => ({ ...r, trial: n + 1 }));
  const groups = groupsOf(waits, checker(waits)).filter((g) => g.key.startsWith("wait"));
  assert.deepEqual(groups.map((g) => g.found.map((f) => f.trial)), [[1]]);
  const asked = (r: TrialRecord) => r.facts.filter((f) => f.type === "mail_sent" && f.actor === "sato").map((f) => f.id!);
  const recorded = [{ id: "r1", ...ruleIssue(groups[0], waits), rechecks: waits.map((r) => ({ key: "r1", trial: r.trial, result: "occurred", facts: asked(r), reason: "" })) }];
  const both = find(waits, { ...NONE, recorded } as unknown as RunJudgement).find((x) => x.size.of === "wait")!;
  assert.deepEqual(both.trials, [1, 2]);
  assert.ok(both.size.value < 30, `拾った回だけなら ${groups[0].found[0].size.value} 分: ${both.size.value}`);
});

const goods = (rows: number) => ["備品の一覧", ...Array.from({ length: rows }, (_, n) => `品名 ${n + 1}: ${ITEMS[n % ITEMS.length]}、置き場は北の棚の ${n + 1} 段目`)].join("\n");

test("書いた物の行と切れ目に番号を振り、選んだ所の字の割合だけを、書いた時間から取る。記録に無い番号は採らない", async () => {
  const r = await trial([ORDER], { sato: [{ mail: "備品の申請" }, write("申請書", goods(4)), write("申請書", `${goods(4)}\n合計は 4 行`)] });
  const [first, second] = numberedOf(r, "sato");
  assert.deepEqual([first.id, first.lines.length, first.lines[1].length, second.lines.flat()], ["w1", 5, 2, ["合計は 4 行"]], "書き直した物は、新しく打った行だけ");
  assert.match(numberedText(r, first), /^### w1: sato が手 #\d+ で書いた「.*」\n1: 備品の一覧\n2: \[1\]品名 1: .*、 \[2\]置き場は北の棚の 1 段目\n/);
  assert.deepEqual(numberedOf(r, "takahashi"), []);
  const min = (...lines: string[]) => minutesOf(r, [{ at: "w1", lines }])?.reduce((n, x) => n + x.type, 0);
  const all = min("1-5")!, near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} と ${b}`);
  near(all, first.w.min);
  near(min("2-5.1")! + min("2-5.2")! + min("1")!, all);
  near(min("2", "2.1", "2-2")!, min("2")!);
  assert.ok(min("2-5.2")! < min("2-5.1")!);
  assert.deepEqual(minutesOf(r, [{ at: "w1", lines: ["1-5"] }, { at: "w2", lines: ["1.1"] }])!.map((x) => x.whole), [true, true]);
  assert.deepEqual(minutesOf(r, []), []);
  const [split] = minutesOf(r, [{ at: "w1", lines: ["1"], unsure: ["2-5"] }])!;
  near(split.type, min("1")!);
  near(split.more.type, all);
  for (const spots of [[{ at: "w9", lines: ["1"] }], [{ at: "w1", lines: ["6"] }], [{ at: "w1", lines: ["1.2"] }], [{ at: "w1", lines: ["3-2"] }], [{ at: "w1", lines: ["全部"] }], [{ at: "w1", lines: ["1"] }, { at: "w1", lines: ["0"] }], [{ at: "w1", lines: ["1"], unsure: ["9"] }]]) assert.equal(minutesOf(r, spots), undefined, JSON.stringify(spots));
});

test("題が物の一部を言う課題の分は、その所だけ。所を決められなければ、時間を言わずに起きた回で言う。用件も、その物のもの", async () => {
  const r = await trial([ORDER], { sato: [{ mail: "備品の申請" }, write("申請書", goods(12)), write("台帳", goods(12))] });
  const steps = r.steps.filter((s) => (s.action as { type: string }).type === "write_file").map((s) => s.step);
  const end = Math.max(...r.steps.map((s) => s.t));
  const b = { id: "b1", trial: 1, actor: "sato", title: "置き場を打つ", text: "佐藤が置き場を打つ。", ask: "置き場は、何回打ちますか", kind: "effort", quotes: [], spans: [{ from: r.steps[0].t, to: end, case: "" }], count: "type", rechecks: [{ trial: 1, key: "b1", result: "occurred", facts: r.facts.filter((f) => f.step && steps.includes(f.step)).map((f) => f.id!), reason: "" }] };
  const shown = (wrote?: Wrote[]) => find([r], { ...NONE, burdens: [{ ...b, wrote }] } as unknown as RunJudgement).find((i) => i.title === b.title)!;
  const size = (spots: Spot[]) => shown([{ trial: 1, spots }]).size;
  const whole = shown().size, part = size([{ at: "w1", lines: ["2-13.2"] }, { at: "w2", lines: ["2-13.2"] }]);
  assert.deepEqual([whole.of, part.of], ["type", "type"]);
  assert.ok(part.value > 0 && part.value < whole.value * 0.6, `${part.value} と ${whole.value}`);
  for (const spots of [[], [{ at: "w9", lines: ["1"] }]]) assert.deepEqual(size(spots), { of: "blocked", value: 1, unit: "trials" });
  // 読み方で分かれる所は、入れても分がほぼ同じなら言い、変わるなら言わない。並べる値は、確かな所の分のまま
  const sure = { at: "w1", lines: ["2-13.2"] }, [plain, few, many] = [sure, { ...sure, unsure: ["1"] }, { ...sure, unsure: ["2-13.1"] }].map((spot) => shown([{ trial: 1, spots: [spot] }]));
  assert.ok(plain.size.of === "type" && plain.size.value > 1);
  assert.deepEqual([few.size, many.size], [plain.size, { of: "blocked", value: 1, unit: "trials" }]);
  assert.equal(many.weight, plain.weight);
  const one = shown([{ trial: 1, spots: [{ at: "w2", lines: ["2-13.2"] }] }]);
  assert.deepEqual([one.refs[0].steps, one.work], [[steps[1]], "備品の申請"]);
  // 評価役のまとまりも同じ
  const redo = await trial([ORDER], { sato: [{ mail: "備品の申請" }, write("申請書", goods(12)), write("申請書", goods(12).replaceAll("北の棚", "南の棚"))] });
  const wrote = redo.steps.filter((s) => (s.action as { type: string }).type === "write_file").map((s) => s.step), j = judged({ steps: wrote, facts: [], kind: "miscommunication" });
  const cluster = (spots?: Spot[]) => find([redo], { ...j, clusters: [{ ...j.clusters[0], ...(spots ? { wrote: [{ trial: 1, spots }] } : {}) }] }).find((i) => i.cluster)!.size;
  assert.equal(cluster().of, "type");
  assert.ok(cluster([{ at: "w2", lines: ["2-13.2"] }]).value < cluster().value);
  assert.deepEqual([[], [{ at: "w2", lines: ["2-4"], unsure: ["5-13"] }]].map((spots) => cluster(spots).unit), ["trials", "trials"]);
  // 書いた時間を言わない手間は、同じ手を指す時間を言わない課題があっても、同じ量とはみなさずに残す
  const again = judged({ steps: wrote, facts: [], kind: "duplicate_or_rework", more: { effect: "detour" } });
  const both = find([redo], { ...again, clusters: [{ ...j.clusters[0], wrote: [{ trial: 1, spots: [] }] }], burdens: [{ ...b, wrote: [{ trial: 1, spots: [{ at: "w2", lines: ["2-4"], unsure: ["5-13"] }] }], spans: [{ from: redo.steps[0].t, to: Math.max(...redo.steps.map((s) => s.t)), case: "" }], rechecks: [{ trial: 1, key: "b1", result: "occurred", facts: redo.facts.filter((f) => f.step && wrote.includes(f.step)).map((f) => f.id!), reason: "" }] }] } as unknown as RunJudgement);
  assert.deepEqual(both.filter((i) => i.size.of === "blocked").map((i) => i.title).sort(), [b.title, j.clusters[0].title].sort());
});

test("見直しと題の係に、書いた物を番号付きで渡す。題を言い直したら、言い直した題で挙げた所を使い、無い番号は決められなかったことにする", async () => {
  const records = await Promise.all([1, 2].map((no) => trial([ORDER], { sato: [{ mail: "備品の申請" }, write("申請書", goods(3))] }, no)));
  const run = async (count: string, title: string, retitled: Spot[], first: Spot[] = [{ at: "w1", lines: ["1-4"] }]) => {
    const b = { id: "b1", trial: 1, actor: "sato", title: "置き場を打つ", text: "置き場を打つ。", ask: "何回打ちますか", kind: "effort", quotes: [], spans: [], count } as unknown as NonNullable<RunJudgement["burdens"]>[number];
    const prompts: Record<string, string> = {}, usage: RunJudgement["llm"] = { calls: 0, cost_usd: 0, wall_ms: 0 };
    const fact = records[0].facts.find((f) => f.type === "file_created")!.id!;
    const llm: LlmProvider = {
      name: "spots",
      async complete({ actorId, prompt }) {
        prompts[actorId] = prompt;
        const text = JSON.stringify(actorId === "judge-title"
          ? { titles: [{ id: "b1", common: "", title: "品名を打つ", parts: ["品名を打つ"], text: "品名を打つ。", asks: ["何回打ちますか"], trials: [1, 2].map((trial) => ({ trial, checks: [{ no: 1, words: "品名", lack: "", ok: true }], reason: "", holds: true, wrote: retitled })) }] }
          : { results: [{ id: "p1", reached: true, parts: [{ say: "打つ", who: "sato", facts: [fact], words: "品名", lack: title, ok: !title }], occurred: true, facts: [fact], reason: "", told: [], wrote: first }] });
        return { text, costUsd: 0, wallMs: 0, usage: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 } };
      },
    };
    await recheckClusters(records.map((r) => stores.get(r)!), records.map((r) => ({ trial: r.trial, dir: "", findings: [] })) as unknown as RunJudgement["trials"], [], llm, parts, usage, [b]);
    assert.equal(usage.error, undefined);
    return { b, prompts };
  };
  const same = await run("type", "", []);
  assert.ok(same.prompts.recheck.includes("### w1: sato が手 #"), "見直しに書いた物を渡す");
  assert.deepEqual([Object.keys(same.prompts), same.b.wrote], [["recheck"], [1, 2].map((trial) => ({ trial, spots: [{ at: "w1", lines: ["1-4"] }] }))]);
  assert.deepEqual((await run("type", "", [], [{ at: "w1", lines: ["1-40"] }])).b.wrote, [1, 2].map((trial) => ({ trial, spots: [] })));
  const again = await run("type", "置き場は無い", [{ at: "w1", lines: ["2-4.1"] }]);
  assert.match(again.prompts["judge-title"], /## 書いた物（b1 だけが使う）[\s\S]*（回 1）### w1: [\s\S]*（回 2）### w1: /);
  assert.deepEqual([again.b.title, again.b.wrote], ["品名を打つ", [1, 2].map((trial) => ({ trial, spots: [{ at: "w1", lines: ["2-4.1"] }] }))]);
  const other = await run("wait", "置き場は無い", []);
  assert.ok(!other.prompts.recheck.includes("### w1:") && !other.prompts["judge-title"].includes("## 書いた物"), "行で数えない量には渡さない");
  assert.equal(other.b.wrote, undefined);
});

test("起きた回には、必ず根拠の手がある。規則が拾わなかった回は見直しの挙げた手を根拠にし、手が 1 つも挙がらなければ数えない", async () => {
  const labels = ["日付", "名前", "場所", "数量", "理由", "返す日"], names = ["鍵の貸出票", "部屋の予約票", "清掃の点検票"];
  const mails = [1, 2, 3].map((n) => ({ ...ORDER, at: `09:0${n}`, subject: `頼みごと ${n}` }));
  const day = (no: number, count: number) => trial(mails, { sato: names.slice(0, count).flatMap((x, n) => [{ mail: `頼みごと ${n + 1}` }, write(`票/${x}`, form(labels, n + 1))]) }, no);
  const records = [await day(1, 3), await day(2, 2)], [group] = groupsOf(records, checker(records)).filter((g) => g.key.startsWith("scratch"));
  assert.deepEqual(group.found.map((f) => f.trial), [1]);
  const made = records[1].facts.filter((f) => f.type === "file_created"), read = records[1].facts.find((f) => f.type === "mail_sent" && !f.step)!;
  const shown = (facts: string[], wrote?: Wrote[]) => find(records, { ...NONE, recorded: [{ id: "r1", ...ruleIssue(group, records), wrote, rechecks: records.map((r, i) => ({ key: "r1", trial: r.trial, result: "occurred", facts: i ? facts : r.facts.filter((f) => f.type === "file_created").map((f) => f.id!), reason: "" })) }] } as unknown as RunJudgement).find((i) => /はじめから書/.test(i.title))!;
  const steps = made.map((f) => f.step!);
  assert.deepEqual(shown(made.map((f) => f.id!)).refs.map((x) => x.steps).slice(1), [steps]);
  const some = shown([made[0].id!], [{ trial: 2, spots: [{ at: "w1", lines: ["1-6"] }, { at: "w2", lines: ["1-6"] }] }]);
  assert.deepEqual([some.trials, some.refs[1].steps, some.work], [[1, 2], steps, "頼みごと 1 など 3 件"]);
  assert.deepEqual(shown([read.id!]).trials, [1], "届いた連絡だけでは、その人が何をしたか分からない");
});

test("時間が測れない課題の大きさは、起きた回で言う", () => {
  const size = (value: number): Size => ({ of: "blocked", value, unit: "trials" });
  assert.deepEqual([sizeText(size(5), 5), sizeText(size(2), 5), sizeText(size(1), 1)], ["毎回", "5 回中 2 回", "1 回中 1 回"]);
});

test("並びは、起きた割合と失った分の掛け算", () => {
  const w = (title: string, trials: number[], loss: number): Weighed => ({ loss, issue: { title, trials, n: 4 } as unknown as Omit<Issue, "id"> });
  assert.deepEqual(order([w("まれで重い", [1], 60), w("いつも軽い", [1, 2, 3, 4], 10), w("いつも重い", [1, 2, 3, 4], 30)]).map((x) => x.issue.title), ["いつも重い", "まれで重い", "いつも軽い"]);
});

test("並べるのに使った値を、1 番を 1 とした割合で課題に持たせる", () => {
  const w = (trials: number[], loss: number): Weighed => ({ loss, issue: { trials, n: 4 } as unknown as Omit<Issue, "id"> });
  const weights = (all: Weighed[]) => order(all).map((x) => x.issue.weight);
  // 1 回あたりに失う分は、30・15・10・0
  assert.deepEqual(weights([w([1], 60), w([], 90), w([1, 2, 3, 4], 10), w([1, 2, 3, 4], 30)]), [1, 0.5, 10 / 30, 0]);
  assert.deepEqual(weights([w([1, 2], 20), w([1, 2, 3, 4], 10)]), [1, 1], "差が無ければ、同じ長さ");
  assert.deepEqual([weights([]), weights([w([], 5), w([], 9)])], [[], [undefined, undefined]], "比べる元が 0 のときは、割合を言わない");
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
  assert.ok(!("weight" in issues[0]), "失った分を言えなければ、欄を入れない");
  assert.deepEqual(issues[0].evidence, { type: "source", doc: "購入のきまり", at: "r2", quote: REPORT.rules.find((r) => r.id === "r2")!.doubt!.quote });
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
    const opts = { specs: "none" as const, judgeLlm: new ScriptedProvider({ judge: [{ findings: [] }], "judge-work": [{ findings: [] }], "burden-find": [{ burdens: [] }], recheck: [(q) => ({ results: [{ id: "p1", reached: true, occurred: true, facts: [/f\d{4}/.exec(q.prompt)![0]], reason: "見た", parts: [{ say: "題", facts: [/f\d{4}/.exec(q.prompt)![0]], ok: true }] }] })] }), log: () => {} };
    const first = await analyzeRun(run, { ...opts, rules: [rules], rulesLlm });
    const kinds = (a: typeof first) => a.issues!.issues.map((i) => i.kind).sort();
    assert.deepEqual(kinds(first), ["doubt", "gap"]);
    assert.deepEqual(first.issues!.issues.map((i) => i.weight), [1, 0], "書き出す課題も、並びと同じ順の値を持つ");
    const digest = fs.readFileSync(path.join(run, "digest.md"), "utf8");
    assert.match(digest, /## つまずき（1 回あたりに失う分の多い順、2 件）/);
    assert.match(digest, /高橋の返事が来るまで、佐藤の仕事が止まる — 1 回中 1 回（行き違い、\d 時間/);
    assert.match(digest, /「課長の了承」が、2 通りに読める — この試行では誰も通らなかった（迷い、2 通り）/);
    assert.match(digest, /- 聞く（課長）: 外出中の了承は、誰が代わりますか/);
    assert.match(digest, /- 困る人・仕事: 佐藤、/);
    assert.match(digest, /- 記録: \d\d:\d\d 佐藤→高橋「/);
    assert.doesNotMatch(digest, /(sato|takahashi)[^/.]|@example/);
    assert.deepEqual(kinds(await analyzeRun(run, opts)), ["doubt", "gap"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("件名の無い発言から始まった仕事の課題には、話した人と相手が付く", async () => {
  const ask = "申請書を作って、台帳にも書いておいてください";
  const spoken = await trial([], { takahashi: [{ action: { type: "say", to: "佐藤", text: ask } }], sato: [{ at: "09:20", ...write("申請書", list("申請書", 5)) }, write("台帳", list("台帳\n書いた日: 10 月 19 日", 5))] });
  const i = find([spoken]).find((x) => x.size.of === "copy")!;
  assert.ok(ask.startsWith(i.work!.replace("…", "")), i.work!);
  assert.deepEqual(i.said, { from: "takahashi", to: ["sato"] });
  const mailed = await trial([ORDER], { sato: [{ mail: "備品の申請" }, write("申請書", list("申請書", 5)), write("台帳", list("台帳\n書いた日: 10 月 19 日", 5))] });
  assert.ok(find([mailed]).every((x) => x.work && !("said" in x)));
  // 発言の仕事とメールの仕事の両方がある 1 日でも、話した人は、仕事の欄に出した用件の物だけ
  const both = await trial([{ at: "10:00", to: "sato", subject: "棚の案内", body: "/mnt/shared/棚の案内.txt を書いてください。" }], {
    takahashi: [{ action: { type: "say", to: "佐藤", text: ask } }],
    sato: [{ at: "09:20", ...write("申請書", list("申請書")) }, { mail: "棚の案内" }, write("棚の案内", "北の棚は 4 段です")],
  });
  const [form, shelf] = both.steps.filter((s) => (s.action as { type?: string } | null)?.type === "write_file").map((s) => s.step);
  const of = (...steps: number[]) => find([both], judged({ steps, facts: [], kind: "miscommunication" })).find((x) => x.cluster)!;
  assert.deepEqual([of(shelf).work, "said" in of(shelf)], ["棚の案内", false]);
  assert.deepEqual(of(form).said, { from: "takahashi", to: ["sato"] });
  assert.deepEqual([of(form, shelf).work, of(form, shelf).said], [`${of(form).work} など 2 件`, of(form).said], "いくつもの用件にまたがっても、先に出した用件の話した人");
});

test("推測で書いた仕事の印: その人が自分から始めた用件の課題にだけ付け、届いた連絡への返事には付けない", async () => {
  const r = await trial([ORDER], {
    sato: [{ mail: "備品の申請" }, write("申請書", list("申請書")), { mail: "椅子の置き場" }, send("takahashi", "Re: 椅子の置き場", "倉庫です。")],
    takahashi: [write("掃除の当番", "月曜は高橋"), send("sato", "椅子の置き場", "椅子はどこに置きますか。")],
  });
  const paper = { name: "x", troubles: [], cannot: [], guesses: ["sato", "takahashi"].map((actor, i) => ({ path: `actors[${i}].goal`, actor, text: `${actor} の仕事`, ask: `${actor} の仕事は合っていますか。` })) };
  const step = (actor: string, type: string, n = 0) => r.steps.filter((s) => s.actor === actor && (s.action as { type: string }).type === type)[n].step;
  const marks = (step: number, actor = "sato") => buildIssues([r], judged({ steps: [step], facts: [], more: { actor } }), undefined, paper).issues.find((i) => i.cluster)!;
  assert.deepEqual(marks(step("sato", "write_file")).guess, undefined, "外から届いた頼みごとの仕事");
  assert.deepEqual(marks(step("takahashi", "write_file"), "takahashi").guess, [{ text: "takahashi の仕事", path: "actors[1].goal" }], "連絡に始まらない、自分の仕事");
  const reply = marks(step("sato", "send_mail"));
  assert.deepEqual(reply.guess?.map((g) => g.path), ["actors[1].goal"], "高橋が自分から始めた用件への返事");
  assert.deepEqual(reply.asks[0], { to: "takahashi", text: "takahashi の仕事は合っていますか。" });
});
