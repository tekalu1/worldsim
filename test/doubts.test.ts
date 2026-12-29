// 決まりの文書から迷う所を探す: 文書の分け方・点の計算・聞き直し・費用の上限。AI は台本。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { findDoubts, rankOf, renderDoubts, type Rule } from "../src/core/doubts.ts";
import type { LlmProvider, LlmRequest } from "../src/core/llm.ts";
import { pool } from "../src/core/pool.ts";
import { splitRules } from "../src/core/rules-text.ts";
import { doubtsInFiles } from "../src/doubts.ts";
import { ScriptedProvider } from "../src/llm/scripted.ts";

// ---------- 文書を文に分ける ----------
const split = (content: string) => splitRules([{ path: "決まり.md", content }]);
const brief = (content: string) => split(content).map((r) => [r.heading, r.text]);

const MARKDOWN = `# 会議室の使い方

総務が管理する。

## 予約
- 予約は前日までに入れる。
  - 空いていれば当日でもよい。
- 使わなくなったら、すぐに取り消す。

## 使った後
机を元に戻す。

ごみは持ち帰る。

---

| 部屋 | 定員 |
|---|---|
| 大 | 20 |

\`\`\`
# 囲みの中は見出しではない

- 印も読まない
\`\`\`
`;
const ARTICLES = `備品購入の決まり\r
\r
第1章 総則\r
（目的）\r
第1条　この決まりは、備品の買い方を定める。\r
第2条の2（範囲） 消耗品は、次のものをいう。\r
　一　紙\r
　二　筆記具\r
第2章 手続\r
第3条 承認\r
１万円以上の備品は、上長の承認を得る。第1条の備品も同じとする。\r
２　急ぐときは、後で承認を得てもよい。\r
`;

test("Markdown は、見出し・箇条書き・段落で分け、上の見出しを名前に残す", () => {
  assert.deepEqual(brief(MARKDOWN).slice(0, 6), [
    ["会議室の使い方", "総務が管理する。"],
    ["会議室の使い方 > 予約", "- 予約は前日までに入れる。\n  - 空いていれば当日でもよい。"],
    ["会議室の使い方 > 予約", "- 使わなくなったら、すぐに取り消す。"],
    ["会議室の使い方 > 使った後", "机を元に戻す。"],
    ["会議室の使い方 > 使った後", "ごみは持ち帰る。\n\n---"],
    ["会議室の使い方 > 使った後", "| 部屋 | 定員 |\n|---|---|\n| 大 | 20 |"],
  ]);
  const fence = split(MARKDOWN).at(-1)!;
  assert.match(fence.text, /^```\n# 囲み[\s\S]*印も読まない\n```$/);
  assert.equal(fence.line, MARKDOWN.split("\n").indexOf("```") + 1);
});

test("条の文書は、条を 1 つの文にし、章・前の行の題・かっこの題を名前にする", () => {
  const rules = brief(ARTICLES);
  const of = (heading: string) => rules.filter(([h]) => h === heading).map(([, t]) => t).join("\n");
  assert.equal(of("第1章 総則 > （目的） 第1条"), "この決まりは、備品の買い方を定める。");
  assert.match(of("第1章 総則 > 第2条の2（範囲）"), /^消耗品は[\s\S]*一　紙[\s\S]*二　筆記具$/);
  assert.match(of("第2章 手続 > 第3条 承認"), /^１万円以上[\s\S]*第1条の備品も同じ[\s\S]*２　急ぐときは/);
  assert.equal(rules[0][1], "備品購入の決まり");
});

test("番号の題は見出しに、並んだ番号は項目にする。題の次に来る番号は、題が無くても並べる", () => {
  assert.deepEqual(brief("1. 予約\n前日までに入れる。\n2. 使った後は、机を元に戻す。\n3. 鍵\n1) 借りるときは記帳する。\n2) 当日中に返す。\n"), [
    ["1. 予約", "前日までに入れる。"],
    ["", "2. 使った後は、机を元に戻す。"],
    ["3. 鍵", "1) 借りるときは記帳する。"],
    ["3. 鍵", "2) 当日中に返す。"],
  ]);
  assert.deepEqual(brief("Section 1. Booking\nBook a room by the day before.\n\nSection 2 applies to every room, including the small ones.\n").map(([h]) => h), ["Section 1. Booking", "Section 1. Booking"]);
});

test("長い文は収まる所まで分け、短い切れ端は隣に付け、1 段落だけの文書は文ごとに分ける", () => {
  const long = `# 決まり\n\n## 3.2 購入\n${Array.from({ length: 60 }, (_, i) => `${i + 1} 番目の備品は、総務（担当。係を含む。）が買う。`).join("")}\n`;
  const parts = split(long);
  assert.ok(parts.length > 1);
  for (const p of parts) {
    assert.ok(p.text.length <= 800, String(p.text.length));
    assert.match(p.text, /買う。$/);
  }
  const table = split(`| 品 | 買い方 |\n|---|---|\n${Array.from({ length: 60 }, (_, i) => `| 備品 ${i + 1} | 総務がまとめて買う |\n`).join("")}`);
  assert.equal(table.length, 60);
  assert.match(table[0].text, /^\| 品 [\s\S]*備品 1 /);
  assert.deepEqual(brief("鍵は総務で借りる。帰るときに必ず返す。以上。"), [["", "鍵は総務で借りる。"], ["", "帰るときに必ず返す。以上。"]]);
  assert.deepEqual(split(" \n\n"), []);
});

test("どう分けても、元の文書は 1 字も落ちない", () => {
  const long = `${"備品の買い方を定める。".repeat(90)}\n\n${"- 紙は総務が買う。\n".repeat(120)}`;
  const texts = [MARKDOWN, ARTICLES, long, `\uFEFF${MARKDOWN}`, "題だけ", "# 題だけ\n## 下も題だけ\n# 次", "（目的）\n\n第1条\n\n第2条", "1. a\n1.1 b\n1.1.1 c\n2. d", "■ 予約\n\n●鍵\n(a) x\n\n---\n", "題\n===\n本文\n\n下の題\n---\n~~~\n閉じない囲み", "| a |\n|---|\n".repeat(300), "あ".repeat(3000), "((((".repeat(400) + "。い。"];
  // 決まった乱数で、行の並びも崩す
  let seed = 7;
  const next = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const lines = [...`${MARKDOWN}${ARTICLES}`.split("\n"), "**注意**", "【鍵】", "3.2 返却", "(1) 紙", "①筆記具", "Section 4. Keys", "　字下げの段落。", "ア　小", "```"];
  for (let i = 0; i < 300; i++) texts.push(Array.from({ length: 1 + next(40) }, () => lines[next(lines.length)]).join("\n"));
  for (const text of texts) {
    const rules = split(text);
    assert.equal(rules.map((r) => r.source).join(""), text.trim() ? text : "");
    const all = text.split("\n");
    for (const r of rules) {
      // 見せる文（見出し＋本文）にも、受け持ちの文字が、見出しの印を除いて残る
      const shown = `${r.heading}${r.text}`.replace(/\s+/g, "");
      for (const line of r.source.split("\n")) {
        const own = line.replace(/^\uFEFF/, "").trim().replace(/^#{1,6}\s+/, "").replace(/\s*#+$/, "").replace(/^\*\*(.*)\*\*$/, "$1").replace(/\s+/g, "");
        if (/^[=-]+$/.test(own)) continue;
        if (r.source.length < 800) assert.ok(shown.includes(own) || rules.some((x) => x.heading.replace(/\s+/g, "").includes(own)), `${own} が無い: ${shown}`);
      }
      assert.ok(all[r.line - 1] !== undefined);
    }
    assert.equal(new Set(rules.map((r) => r.id)).size, rules.length);
  }
});

test("文書が 2 つ以上なら、id を通しで振り、文書の名前を見出しに入れる", () => {
  const rules = splitRules([{ path: "会議室.md", content: "# 予約\n前日までに入れる。" }, { path: "備品.txt", content: "紙は総務が買う。" }]);
  assert.deepEqual(rules.map((r) => [r.id, r.path, r.heading]), [["r1", "会議室.md", "会議室.md > 予約"], ["r2", "備品.txt", "備品.txt"]]);
});

// ---------- 点の計算 ----------
const RULES: Rule[] = ["予約は前日までに入れる。", "使った後は机を元に戻す。", "鍵は当日中に返す。"].map((text, i) => ({ id: `r${i + 1}`, heading: `第${i + 1}条`, text }));
const scene = (main: string, also?: string[]) => ({ facts: "事実。", question: "どうするか。", main, also });
const WHY = { quote: "前日まで", why: "時刻が無い。", split: { facts: "前日の夜に入れた。", reading_a: "使える。", reading_b: "使えない。" }, settled_by: "r3", ask_whom: "総務", ask_what: "前日の何時までか。" };
const idOf = (req: LlmRequest) => /stop at provision \[(r\d+)\]/.exec(req.prompt)![1];
const whyFor = (req: LlmRequest) => ({ ...WHY, quote: RULES.find((r) => r.id === idOf(req))!.text.slice(0, 4) });
const rater = (points: Record<string, number>, more = {}) => new ScriptedProvider({ "doubts-rate": [points], "doubts-scene": [{ cases: [...Array(5).fill(scene("r1", ["r3"])), scene("r9", ["r2"]), scene("r3")] }], "doubts-why": [whyFor], ...more });

test("順位は 0〜1 の位置にし、同点は真ん中に置く", () => {
  assert.deepEqual(rankOf([5, 1, 5, 9]), [0.5, 0, 0.5, 1]);
  assert.deepEqual(rankOf([3]), [0]);
});

test("点は、見比べの順位と場面の順位の平均。知らない文の場面は数えない", async () => {
  const writer = rater({ r1: 2, r2: 9, r3: 5 });
  const second = rater({ r1: 3, r2: 8, r3: 1 });
  const report = await findDoubts(RULES, { raters: [writer, second], writer, top: 1 });
  // 見比べ: r2 = 1、r1 = r3 = 0.25（同点）→ 順位 1・0.25・0.25。場面: r1 = 3×5、r3 = 3 + 1×5、r2 = 0（r9 の場面ごと捨てる）
  assert.deepEqual(report.rules.map((r) => [r.rank, r.id, r.look, r.scene, r.score]), [[1, "r1", 0.25, 1, 0.625], [2, "r2", 1, 0, 0.5], [3, "r3", 0.25, 0.5, 0.375]]);
  assert.equal(report.rules[0].cases.length, 40);
  assert.deepEqual(report.rules[0].doubt!.settled_by, ["r3"]);
  assert.equal(report.rules[1].doubt, undefined);
  // 見比べは 3 つの問い × 3 回ずつ、場面は 8 つの立場、理由は 1 つ
  assert.equal(second.calls.length, 9);
  assert.equal(writer.calls.length, 9 + 8 + 1);
  assert.equal(new Set(writer.calls.filter((c) => c.actorId === "doubts-rate").map((c) => c.prompt)).size, 3);
  assert.equal(new Set(writer.calls.filter((c) => c.actorId === "doubts-scene").map((c) => c.prompt)).size, 8);
  assert.equal(report.llm.calls, 27);
  const md = renderDoubts(report);
  assert.match(md, /## 1\. 第1条[\s\S]*前日の夜に入れた。[\s\S]*答えがありそうな文\*\*: 第3条[\s\S]*聞く相手\*\*: 総務[\s\S]*前日の何時までか。[\s\S]*2\. 第2条/);
});

test("120 を超える文は、全部を見せたまま、点だけを 100 ずつに分けて聞く", async () => {
  const rules = Array.from({ length: 121 }, (_, i) => ({ id: `r${i + 1}`, heading: "", text: `${i + 1} 番の棚を使う。` }));
  const writer = new ScriptedProvider({
    "doubts-rate": [(req) => Object.fromEntries((/holding all 100 ids/.test(req.prompt) ? rules.slice(0, 100) : rules.slice(100)).map((r) => [r.id, Number(r.id.slice(1))]))],
    "doubts-scene": [{ cases: Array(6).fill(scene("r121")) }],
  });
  const report = await findDoubts(rules, { raters: [writer], writer, top: 0 });
  const asked = writer.calls.filter((c) => c.actorId === "doubts-rate");
  assert.equal(asked.length, 3 * 3 * 2);
  for (const c of asked) assert.ok(c.prompt.includes("[r1] ") && c.prompt.includes("[r121] "));
  assert.equal(report.rules[0].id, "r121");
  assert.equal(report.rules.at(-1)!.look, 0);
});

// ---------- 聞き直し ----------
test("足りない返事は同じ文面で聞き直し、4 回だめなら順位を出さない", async () => {
  const good = { r1: 1, r2: 2, r3: 3 };
  const writer = rater(good, { "doubts-rate": ["読めない", { r1: 1, r2: 2 }, { r1: 1, r2: 2, r3: "3" }, good] });
  const report = await findDoubts(RULES, { raters: [writer], writer, top: 0, concurrency: 1 });
  const asked = writer.calls.filter((c) => c.actorId === "doubts-rate");
  assert.equal(asked.length, 9 + 3);
  assert.equal(new Set(asked.slice(0, 4).map((c) => c.prompt)).size, 1);
  assert.equal(report.llm.calls, writer.calls.length);

  const never = rater({ r1: 1 });
  await assert.rejects(findDoubts(RULES, { raters: [never], writer: never, concurrency: 1 }), /4 回聞いても.*r2 の点が無い/);
  assert.equal(never.calls.length, 4);
});

test("理由は、その文に無い引用を採らない。書けなくても順位は残す", async () => {
  const writer = rater({ r1: 9, r2: 5, r3: 1 }, { "doubts-why": [(req: LlmRequest) => (idOf(req) === "r1" ? { ...WHY, quote: "どこにも無い言葉" } : whyFor(req))] });
  const report = await findDoubts(RULES, { raters: [writer], writer });
  assert.equal(report.rules.find((r) => r.id === "r1")!.doubt, null);
  assert.equal(writer.calls.filter((c) => c.actorId === "doubts-why" && idOf(c) === "r1").length, 4);
  assert.ok(report.rules.filter((r) => r.id !== "r1").every((r) => r.doubt));
  assert.match(renderDoubts(report), /理由は書けなかった/);
});

test("並べて流す仕事は、1 つ失敗したら残りを始めず、流れている分を待つ", async () => {
  const started: number[] = [];
  let finished = false;
  await assert.rejects(
    pool([0, 1, 2, 3], 2, async (i) => {
      started.push(i);
      if (i === 0) throw new Error("だめ");
      await new Promise((r) => setTimeout(r, 20));
      finished = true;
    }),
    /だめ/,
  );
  assert.deepEqual(started, [0, 1]);
  assert.ok(finished);
});

// ---------- 命令 ----------
test("文書のファイルから JSON と Markdown を書く。費用の上限に達したら何も書かない", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-doubts-"));
  try {
    const file = path.join(dir, "会議室.md");
    fs.writeFileSync(file, RULES.map((r) => `## ${r.heading}\n${r.text}\n`).join("\n"));
    const models: string[] = [];
    const provider = (costUsd: number) => (model: string): LlmProvider => {
      models.push(model);
      const inner = rater({ r1: 3, r2: 2, r3: 1 });
      return { name: model, complete: async (req) => ({ ...(await inner.complete(req)), costUsd }) };
    };
    const out = path.join(dir, "out");
    await assert.rejects(doubtsInFiles([file], { outDir: out, provider: provider(1), maxCostUsd: 5 }), /費用の上限/);
    assert.ok(!fs.existsSync(out));

    const r = await doubtsInFiles([file], { outDir: out, provider: provider(0.01), maxCostUsd: 5 });
    assert.deepEqual(models.slice(0, 2), ["sonnet", "haiku"]);
    const saved = JSON.parse(fs.readFileSync(path.join(out, "doubts.json"), "utf8"));
    assert.equal(saved.rules[0].id, r.rules[0].id);
    assert.equal(saved.rules[0].path, "会議室.md");
    assert.match(fs.readFileSync(path.join(out, "doubts.md"), "utf8"), /## 1\. 第1条\n\n会議室\.md:2 \[r1\]\n/);

    await assert.rejects(doubtsInFiles([file], { llm: "scripted" }), /api か cli/);
    fs.writeFileSync(file, Buffer.from([0xc6, 0xfc, 0xcb, 0xdc]));
    await assert.rejects(doubtsInFiles([file], { provider: provider(0) }), /UTF-8/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
