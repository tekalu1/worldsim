// 人をまたいだ用件の流れを、記録から規則で組み立てる（AI を使わない）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildWorkTrace } from "../src/core/trace.ts";
import { MemoryStore } from "../src/core/store.ts";
import { RunLog } from "../src/core/records.ts";
import { buildWorkFlow, hasExchange, renderWorkFlow, similarity, topicOf, type FlowSignal, type Person } from "../src/core/work-flow.ts";
import type { ActorStepRecord, FactBase } from "../src/core/records.ts";

const PEOPLE: Person[] = [
  { id: "sato", name: "佐藤", mail: "sato@example.test" },
  { id: "tanaka", name: "田中", mail: "tanaka@example.test" },
  { id: "suzuki", name: "鈴木", mail: "suzuki@example.test" },
  { id: "kato", name: "加藤", mail: "kato@example.test" },
];
const address = (id: string) => PEOPLE.find((p) => p.id === id)?.mail ?? id;

/** 分で時刻を指定して、事実と手を足していく。 */
function record() {
  const facts: FactBase[] = [];
  const steps: ActorStepRecord[] = [];
  const clock = (min: number) => `${String(9 + Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}:00`;
  const fact = (min: number, type: string, rest: Record<string, unknown>) => {
    const id = `f${String(facts.length + 1).padStart(4, "0")}`;
    facts.push({ id, t: (540 + min) * 60_000, w: "", tc: clock(min), type, ...rest } as unknown as FactBase);
    return id;
  };
  const step = (min: number, actor: string, action: Record<string, unknown>, result = "ok") => {
    const n = steps.length + 1;
    steps.push({ step: n, t: (540 + min) * 60_000, tc: clock(min), actor, thought: "", action, result } as unknown as ActorStepRecord);
    return n;
  };
  return {
    facts,
    steps,
    fact,
    step,
    mail(min: number, from: string, to: string[], subject: string, body: string) {
      const n = step(min, from, { type: "send_mail", to: to.map(address), subject, body });
      return fact(min, "mail_sent", { actor: from, step: n, from: address(from), to: to.map(address), subject, mail_id: `m${n}` });
    },
    incoming(min: number, event: string, from: string, to: string[], subject: string) {
      return fact(min, "mail_sent", { by: `event:${event}`, from, to: to.map(address), subject, mail_id: `e-${event}` });
    },
    say(min: number, from: string, to: string, text: string) {
      const n = step(min, from, { type: "say", to, text });
      return fact(min, "say", { actor: from, step: n, to, text, heard_by: [to] });
    },
    write(min: number, actor: string, path: string, content: string) {
      const n = step(min, actor, { type: "write_file", path, content });
      fact(min, "action_result", { actor, step: n, ok: true });
      return fact(min, "file_created", { actor, step: n, path });
    },
    flow(events: { id: string; action: { kind: string; body: string } }[] = []) {
      const store = new MemoryStore();
      const log = new RunLog(store);
      for (const s of steps) {
        if (!facts.some(f => f.step === s.step && f.type === "action_result"))
          fact(s.t / 60000 - 540, "action_result", { actor: s.actor, step: s.step, ok: true });
        const prev = steps.findLast(x => x.actor === s.actor && x.step < s.step);
        const heard = facts.filter(f => f.type === "say" && f.t < s.t && (!prev || prev.t < f.t) && (f.heard_by as string[]).includes(s.actor));
        const text = (prev?.result ?? "時刻") + heard.map(f => "「" + f.text + "」").join("");
        s.observation = { heard: heard.map(f => f.id!), blob: log.blob(text), result: [0, text.length], resultOf: prev?.step };
      }
      return buildWorkFlow(buildWorkTrace({ store, people: PEOPLE, facts, steps, events }));
    },
  };
}

const of = (signals: FlowSignal[], kind: FlowSignal["kind"]) => signals.filter((s) => s.kind === kind);

test("返事まで長く待った依頼と、返事の無い依頼を挙げる。短い待ち・お知らせは挙げない", () => {
  const r = record();
  const ask = r.mail(0, "sato", ["tanaka"], "見積の金額", "金額の確認をお願いします");
  r.step(5, "sato", { type: "wait", minutes: 30 });
  const answer = r.mail(45, "tanaka", ["sato"], "Re: 見積の金額", "確認しました");
  const quick = r.say(50, "sato", "suzuki", "会議室の鍵はどこですか？");
  r.say(52, "suzuki", "sato", "受付の棚です");
  const silent = r.say(60, "tanaka", "kato", "明日の当番を代わってもらえますか？");
  r.mail(70, "sato", ["tanaka", "suzuki", "kato"], "席替えのお知らせ", "来週から席が変わります。ご確認ください");
  r.step(80, "kato", { type: "finish" });
  r.fact(100, "run_finished", {});

  const flow = r.flow();
  const [slow] = of(flow.signals, "slow_reply");
  assert.deepEqual(slow.facts, [ask, answer]);
  assert.match(slow.text, /45 分後/);
  assert.match(slow.text, /手 1（うち待ち 1）/);
  assert.equal(of(flow.signals, "slow_reply").length, 1);
  assert.ok(!flow.signals.some((s) => s.kind !== "asked_one_person" && s.facts.includes(quick)));
  const none = of(flow.signals, "no_reply");
  assert.deepEqual(none.map((s) => s.facts), [[silent]], "3 人以上あてのお知らせは、返事を待つ用件にしない");
  assert.match(none[0].text, /40 分/);
  assert.equal(flow.messages.find((m) => m.id === ask)!.reply!.after_min, 45);
});

test("次に来た別件の連絡を返事にせず、似た件名なら返事の有無を保留する", () => {
  const r = record();
  r.mail(0, "sato", ["tanaka"], "会議室の備品の購入", "承認してください");
  r.mail(5, "tanaka", ["sato"], "駐車場", "入口は北側です");
  assert.equal(r.flow().messages[0].reply, undefined);
  r.mail(8, "tanaka", ["sato"], "会議室の備品の購入について", "確認しました");
  const flow = r.flow();
  assert.equal(flow.messages[0].reply, undefined);
  assert.equal(flow.messages[0].uncertainReply, true);
  assert.equal(of(flow.signals, "no_reply").length, 0);
});

test("別件名での折り返し・終了直前の依頼・同じ相手との往復を未回答や集中としない", () => {
  const r = record();
  r.mail(0, "sato", ["tanaka"], "会議室を予約してください", "来週の会議の会場をお願いします");
  r.step(1, "tanaka", { type: "wait", minutes: 1 });
  r.mail(2, "tanaka", ["sato"], "予約結果", "第一会議室が取れました");
  r.mail(50, "sato", ["tanaka"], "参加人数", "椅子は足りますか？");
  r.mail(51, "sato", ["tanaka"], "備品", "時計もありますか？");
  r.step(52, "tanaka", { type: "finish" });
  r.fact(55, "run_finished", {});
  const flow = r.flow();
  assert.equal(of(flow.signals, "no_reply").length, 0);
  assert.equal(of(flow.signals, "asked_one_person").length, 0);
  assert.doesNotMatch(renderWorkFlow(flow), /返しを確認できず/);
});

test("同じ書き手の変更をアプリが繰り返し知らせても本人の再送にしない", () => {
  const r = record();
  for (const min of [5, 10]) r.fact(min, "mail_sent", {
    by: "app", author: "sato", from: "notice@example.test", to: [address("tanaka")],
    subject: "会議室の予約", body: "利用時間が変更されました", mail_id: "n" + min,
  });
  const flow = r.flow();
  assert.equal(flow.messages.length, 2);
  assert.equal(of(flow.signals, "resent").length, 0);
});

test("同じ内容の送り直しと、別の人への聞き直しを分けて挙げる", () => {
  const r = record();
  const first = r.mail(0, "sato", ["tanaka"], "交通費の締め日", "今月の交通費の締め日を教えてください");
  const again = r.mail(10, "sato", ["tanaka"], "交通費の締め日（再送）", "今月の交通費の締め日を教えてください。急ぎです");
  const one = r.say(20, "suzuki", "tanaka", "検収書のひな形はどこにありますか");
  const two = r.say(25, "suzuki", "kato", "検収書のひな形はどこにありますか");
  const flow = r.flow();
  assert.deepEqual(of(flow.signals, "resent").map((s) => s.facts), [[first, again]]);
  assert.deepEqual(of(flow.signals, "asked_around").map((s) => s.facts), [[one, two]]);
});

test("往復の多いやり取りと、1 人に集まる問いを挙げる", () => {
  const r = record();
  const a = r.mail(0, "sato", ["tanaka"], "案内文", "案内文を作ってください");
  const b = r.mail(5, "tanaka", ["sato"], "Re: 案内文", "送ります。どうでしょうか");
  const c = r.mail(10, "sato", ["tanaka"], "Re: Re: 案内文", "宛先は社内向けに直してください");
  r.say(20, "suzuki", "tanaka", "倉庫の予約は誰に頼めばいいですか");
  const flow = r.flow();
  const [round] = of(flow.signals, "round_trips");
  assert.deepEqual(round.facts, [a, b, c]);
  assert.match(round.text, /3 回行き来/);
  const one = of(flow.signals, "asked_one_person").find((s) => s.people[0] === "tanaka")!;
  assert.ok(one.people.includes("sato") && one.people.includes("suzuki"));
});

test("同じファイル・似た中身のファイル・似た連絡を、別々の人がした仕事として挙げる", () => {
  const r = record();
  r.write(0, "sato", "共有/一覧.txt", "4 月の備品の一覧。ペン 10 本、ノート 5 冊");
  r.write(10, "tanaka", "共有/一覧.txt", "4 月の備品の一覧。ペン 10 本、ノート 5 冊、付箋 3 個");
  r.write(20, "suzuki", "共有/集計A.txt", "来客の人数の集計。月曜 12 人、火曜 9 人、水曜 15 人");
  r.write(30, "kato", "共有/集計B.txt", "来客の人数の集計。月曜 12 人、火曜 9 人、水曜 15 人、木曜 8 人");
  const x = r.mail(40, "suzuki", ["sato"], "来客の人数", "今週の来客の人数は 36 人でした");
  const y = r.mail(50, "kato", ["sato"], "来客の人数の報告", "今週の来客の人数は 44 人でした");
  const flow = r.flow();
  assert.deepEqual(of(flow.signals, "same_file").map((s) => s.people), [["sato", "tanaka"]]);
  const similar = of(flow.signals, "similar_work");
  assert.ok(similar.some((s) => s.facts.join() === [x, y].join()));
  assert.ok(similar.some((s) => /集計A.*集計B/.test(s.text)));
});

test("2 人に届いた外からの用件に、それぞれが返したら挙げる。本文は Scenario の出来事から取る", () => {
  const r = record();
  r.incoming(0, "ask", "client@example.test", ["sato", "tanaka"], "納期の問い合わせ");
  r.mail(5, "sato", ["client@example.test"], "Re: 納期の問い合わせ", "5 日です");
  r.mail(9, "tanaka", ["client@example.test"], "Re: 納期の問い合わせ", "7 日です");
  const flow = r.flow([{ id: "ask", action: { kind: "mail", body: "納期を教えてください" } }]);
  assert.equal(of(flow.signals, "answered_twice").length, 1);
  assert.equal(flow.messages[0].body, "納期を教えてください");
});

test("評価役に渡す文字には、事実の id・開いた時刻・ファイルの中身が入る", () => {
  const r = record();
  const ask = r.mail(0, "sato", ["tanaka"], "手順", "手順書を見てください");
  const read = r.step(14, "tanaka", { type: "read_mail", id: "m1" }, "件名: 手順\n\n手順書を見てください");
  r.fact(14, "action_result", { actor: "tanaka", step: read, ok: true });
  r.step(15, "tanaka", { type: "wait", minutes: 5 });
  const n = r.step(20, "tanaka", { type: "read_file", path: "共有/手順.txt" }, "共有/手順.txt:\n依頼は依頼票で出す");
  r.fact(20, "action_result", { actor: "tanaka", step: n, ok: true });
  r.step(21, "tanaka", { type: "finish" });
  const flow = r.flow();
  const text = renderWorkFlow(flow);
  assert.ok(hasExchange(flow));
  assert.match(text, new RegExp(`${ask} 09:00 佐藤→田中 メール「手順」`));
  assert.match(text, /田中が開いた 09:15/);
  assert.match(text, /中身: 依頼は依頼票で出す/);
});

test("やり取りの無い記録は、人をまたいだ流れが無い", () => {
  const r = record();
  r.write(0, "sato", "メモ.txt", "自分の控え");
  assert.equal(hasExchange(r.flow()), false);
});

test("件名の返信の印と飾りを落とし、似た文を見分ける", () => {
  assert.equal(topicOf("Re: RE：【至急】見積の件"), "見積の件");
  assert.ok(similarity("締め日を教えてください", "締め日を教えてください。急ぎです") > 0.5);
  assert.ok(similarity("締め日を教えてください", "倉庫の鍵を返しました") < 0.1);
});

test("席にいない相手への声は、ほかの人に聞こえても本人あてにして、返事の無い依頼に挙げる", () => {
  const r = record();
  const ask = r.fact(0, "say", { actor: "sato", to: "tanaka", text: "この金額を確認してもらえますか？", heard_by: ["suzuki"], absent: ["tanaka"] });
  r.step(39, "tanaka", { type: "finish" });
  r.fact(40, "run_finished", {});
  const flow = r.flow();
  assert.deepEqual(flow.messages[0].to, ["tanaka"]);
  assert.match(flow.messages[0].body, /席にいない/);
  assert.deepEqual(of(flow.signals, "no_reply").map((s) => s.facts), [[ask]]);
});
