// 人の時間。ふつうの仕事が人の常識の範囲に収まること、写し・複製・見直しを取り違えないことを確かめる。
import assert from "node:assert/strict";
import test from "node:test";
import type { Action } from "../src/core/actions.ts";
import { MemoryEnvironment } from "../src/core/memory-env.ts";
import { addPace, noPace, PACE, Pacer, paceMs, screenTexts, splitCopied, type Pace } from "../src/core/pace.ts";
import { createParts } from "../src/core/parts.ts";
import { runWorld } from "../src/core/run.ts";
import { MemoryStore } from "../src/core/store.ts";
import { parseScenario, parseWorld } from "../src/core/validate.ts";
import { office } from "../src/embed/office.ts";
import { ScriptedProvider } from "../src/llm/scripted.ts";

const all = (l: "low" | "mid" | "high") => ({ browser: l, files: l, mail: l });
const mid = new Pacer(all("mid"));
const desk = { source: "", screen: "" };
const minutes = (p: Pace) => paceMs(p) / 60_000;
const total = (...ps: Pace[]) => ps.reduce(addPace, noPace());
const between = (n: number, lo: number, hi: number) => assert.ok(n >= lo && n <= hi, `${n.toFixed(2)} が ${lo}〜${hi} に無い`);

const REQUEST = "田中さん\n\n来週の会議で使う部屋を予約してください。\n日時は 10 月 26 日の 13:00 から 15:00、参加者は 8 人です。\n取れた部屋の名前を返信で教えてください。\n\n鈴木";
const REPLY = "鈴木さん\n\n会議室 B を予約しました。\n日時は 10 月 26 日の 13:00 から 15:00 です。プロジェクターも使えます。\n変更があれば、ご連絡ください。\n\n田中";

test("ふつうの仕事が、人の常識の範囲に収まる", () => {
  // メール 1 通を読んで返信する
  const seen = new Set<string>();
  const mail = total(
    mid.act({ type: "read_mail", id: "m1" }, desk),
    mid.read(REQUEST, "text", seen),
    mid.act({ type: "send_mail", to: "suzuki@example.test", subject: "Re: 部屋の予約", body: REPLY }, { ...desk, source: `部屋の予約\n${REQUEST}` }),
  );
  between(minutes(mail), 1.5, 5);

  // 登録の画面を開き、4 つの欄を埋めて 1 件登録する
  const screen = ["件名", "説明", "担当", "期日"].map((n, i) => `- textbox "${n}" [ref=e${i}]`).join("\n") + '\n- button "登録" [ref=e9]';
  const values = ["会議室のプロジェクターが映らない", "電源は入るが、ノートパソコンをつないでも画面が出ない。金曜の打ち合わせまでに直してほしい。", "中村", "2026-10-23"];
  const ticket = total(
    mid.act({ type: "goto", url: "http://tracker/new" }, { ...desk, source: "http://tracker/new" }),
    mid.read(screen, "screen", new Set()),
    ...values.map((text, i) => mid.act({ type: "fill", ref: `e${i}`, text }, { ...desk, screen })),
    mid.act({ type: "click", ref: "e9" }, { ...desk, screen }),
  );
  between(minutes(ticket), 1.5, 5);

  // 1 ページ（800 字）の報告書を自分で書く
  const report = mid.act({ type: "write_file", path: "/r/report.md", content: "今月の備品の使われ方をまとめる。".repeat(50) }, desk);
  between(minutes(report), 15, 30);
  assert.ok(report.type / paceMs(report) > 0.95, "ほとんどが打つ時間");
});

test("打つ: 見たものを写す分と自分で書く分を分け、日本語と英語を別の速さで数える", () => {
  const source = "申請番号 R-0412 / 大会議室のプロジェクターが映らない";
  assert.deepEqual(splitCopied("R-0412、大会議室のプロジェクターを直す", source), { copied: ["R-0412", "大会議室のプロジェクター"], composed: "、を直す" });
  const typed = (content: string, src = "", p = mid) => p.act({ type: "gui_type", text: content }, { ...desk, source: src });
  assert.equal(Math.round(typed("あ".repeat(50), "あ".repeat(50)).type), 60_000);
  assert.equal(Math.round(typed("あ".repeat(50)).type), Math.round((50 / 40.44) * 60_000));
  const mixed = typed("abc定例");
  assert.equal(Math.round(mixed.type), Math.round((3 / PACE.en_compose.value + 2 / PACE.ja_compose.value.mid) * 60_000));
  assert.ok(typed("あいう", "", new Pacer(all("low"))).type > typed("あいう").type);
  assert.ok(typed("あいう", "", new Pacer(all("high"))).type < typed("あいう").type);
});

test("打つ量に数えない: 複製・貼り付け・引用・もとからある行・欄に入っている文字", () => {
  const none = (a: Action, d = {}) => assert.equal(mid.act(a, { ...desk, ...d }).typed_chars, 0, JSON.stringify(a));
  none({ type: "copy_file", src: "/a/表.csv", dst: "/b/表.csv" });
  none({ type: "gui_key", key: "ctrl+v" });
  none({ type: "send_mail", to: "a@example.test", subject: "Re: 予約", body: "> 部屋を取ってください" }, { source: "件名: 予約" });
  none({ type: "write_file", path: "/a/x.md", content: "一行目\n二行目" }, { existing: "二行目\n一行目\n" });
  assert.equal(mid.act({ type: "write_file", path: "/a/x.md", content: "一行目\n三行目" }, { ...desk, existing: "一行目" }).typed_chars, 3);
  const screen = '- textbox "件名" [ref=e1]: 会議室の予約';
  assert.equal(mid.act({ type: "fill", ref: "e1", text: "会議室の予約（変更）" }, { ...desk, screen }).typed_chars, 4);
  // 貼り付けられるのは、目の前にある文だけ。短い写しは打つ方が速い
  const draft = "案内の下書きです。会議は月曜の午後に、大会議室で開きます。";
  const pasted = mid.act({ type: "write_file", path: "/a/案内.md", content: `${draft}\n以上`, paste: true }, { ...desk, source: `案内.md\n${draft}` });
  assert.deepEqual([pasted.pasted_chars, pasted.typed_chars], [draft.length + 1, "案内.md".length + 2]);
  assert.equal(mid.act({ type: "gui_type", text: draft, paste: true }, desk).pasted_chars, 0);
  assert.equal(mid.act({ type: "gui_type", text: "R-0412", paste: true }, { ...desk, source: "R-0412" }).typed_chars, 6);
  // 今の画面に無い番号は、打ち始めない
  none({ type: "fill", ref: "e7", text: "長い文章" }, { screen });
});

test("読む: 新しく目に入った行だけを数え、見直した量は別に残す", () => {
  const seen = new Set<string>();
  const first = mid.read(REQUEST, "text", seen);
  assert.ok(first.read > 0 && first.reread_chars === 0);
  const again = mid.read(REQUEST, "text", seen);
  assert.deepEqual([again.read, again.read_chars, again.reread_chars], [0, 0, first.read_chars]);
  // 引用されて返ってきた文も、もう読んでいる
  assert.equal(mid.read(REQUEST.replace(/^/gm, "> "), "text", seen).read, 0);
  assert.ok(mid.read("一覧の行", "list", new Set()).read < mid.read("一覧の行", "text", new Set()).read);
});

test("画面: 短い部品は探す時間、長い文は読む時間。長い画面を全部は読まない", () => {
  assert.deepEqual(screenTexts('- row "佐藤 承認" [ref=e1]:\n  - cell "佐藤" [ref=e2]\n  - link "開く" [ref=e3]:\n    - /url: http://x\n- text: 承認'), ["佐藤", "開く", "承認"]);
  const buttons = mid.read(Array.from({ length: 20 }, (_, i) => `- button "項目${i}" [ref=e${i}]`).join("\n"), "screen", new Set());
  assert.deepEqual([buttons.scanned, Math.round(buttons.read)], [20, 2000]);
  const page = Array.from({ length: 100 }, (_, i) => `- paragraph [ref=e${i}]: ${i} 番目の段落では、備品の使い方と片付け方を、順番に説明しています。`).join("\n");
  const long = mid.read(page, "screen", new Set());
  assert.ok(long.read < mid.read(page, "text", new Set()).read / 2);
  assert.ok(long.read > 25_000);
});

test("話す時間は拍と語で数える。足した手は、秒数が無ければ引数を入れる手間から出す", () => {
  assert.equal(mid.speak("あいうえおかきく").speak, 1000);
  assert.ok(mid.speak("Could you check the room?").speak > 1000);
  const app = (args: Record<string, unknown>, seconds?: number) => mid.act({ type: "app", name: "submit", args, seconds }, desk);
  assert.equal(app({ memo: "長い説明".repeat(20) }, 60).operate, 60_000);
  assert.ok(paceMs(app({ memo: "長い説明".repeat(20) })) > paceMs(app({ memo: "短い" })));
});

const world = (extra: object = {}, person: object = {}) => {
  const o = office({ name: "office", people: [{ id: "sato", name: "佐藤", role: "担当", goal: "案内を書く" }, { id: "mori", name: "森", role: "確認", goal: "確かめる", behavior: "reactive" }] });
  return parseWorld({ ...o, ...extra, actors: [{ ...o.actors[0], ...person }, o.actors[1]] }, createParts());
};

async function run(w: ReturnType<typeof world>, actions: object[], stop = "12:00") {
  const llm = new ScriptedProvider({ sato: [...actions, { type: "finish" }].map((action) => ({ thought: "", action })), mori: [{ thought: "", action: { type: "finish" } }] });
  return runWorld({ world: w, scenario: parseScenario({ name: "s", start: "09:00", stop: { at: stop } }, w, createParts()), env: new MemoryEnvironment(w), store: new MemoryStore(), llm, runId: "r" });
}

test("書いたものは書き終わりに届き、内訳が手の記録に残る", async () => {
  const send = { type: "send_mail", to: "mori@example.test", subject: "案内", body: "会議の案内です。".repeat(20) };
  const r = await run(world(), [send]);
  const s = r.steps[0];
  assert.equal(s.t - s.began!, paceMs(s.pace!));
  assert.ok(s.t - s.began! > 3 * 60_000);
  assert.equal(r.facts.find((f) => f.type === "mail_sent")!.t, s.t);
  assert.ok(r.steps.find((x) => x.actor === "mori")!.began! >= s.t);
  // 時間切れで書き終わらなかった手は、送られず、そうと分かる事実が残る
  const cut = await run(world(), [send], "09:01");
  assert.equal(cut.steps.length, 0);
  assert.ok(!cut.facts.some((f) => f.type === "mail_sent"));
  assert.deepEqual(cut.facts.filter((f) => f.type === "action_unfinished").map((f) => [f.actor, f.action]), [["sato", "send_mail"]]);
});

test("速さは World と人ごとに変えられる。人ごとの値が勝つ", async () => {
  const write = { type: "write_file", path: "/mnt/shared/a.md", content: "あ".repeat(100) };
  const typeMs = async (w: ReturnType<typeof world>) => (await run(w, [write])).steps[0].pace!.type;
  const base = await typeMs(world());
  const fast = await typeMs(world({ pace: { ja_compose: 400 } }));
  assert.ok(fast < base / 5);
  assert.ok((await typeMs(world({ pace: { ja_compose: 400 } }, { pace: { ja_compose: { low: 1, mid: 40.44, high: 100 } } }))) > fast * 5);
  assert.throws(() => world({ pace: { ja_compose: 0 } }));
  assert.throws(() => world({ pace: { typing: 10 } }));
});
