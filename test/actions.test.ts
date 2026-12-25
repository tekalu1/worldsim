import assert from "node:assert/strict";
import { test } from "node:test";
import { ActionSchema, durationMs, extractJson, isGuiAction, parseDecision } from "../src/core/actions.ts";
import { MAIL_RE, describeAction, screenSignature } from "../src/core/actor.ts";
import { pickMailId, pickUrl } from "../src/llm/demo.ts";
import { renderTemplate } from "../src/run.ts";

test("extractJson: 前置き・コードフェンス・文字列中の波括弧を許す", () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('考えました。\n```json\n{"a":{"b":"}"}}\n```\n以上'), { a: { b: "}" } });
  assert.deepEqual(extractJson('前置き {"x":"a\\"}b"} 後ろ'), { x: 'a"}b' });
  assert.throws(() => extractJson("JSON はありません"));
  assert.throws(() => extractJson('{"a":1'));
});

test("parseDecision: 正しい手を通し、壊れた返事は理由つきで返す", () => {
  const ok = parseDecision('{"thought":"見る","action":{"type":"click","ref":"e12"}}');
  assert.ok(ok.ok && ok.decision.action.type === "click" && ok.decision.thought === "見る");

  const noThought = parseDecision('{"action":{"type":"finish"}}');
  assert.ok(noThought.ok && noThought.decision.thought === "");

  const parse = parseDecision("すみません、できません");
  assert.ok(!parse.ok && parse.reason === "parse");

  const schema = parseDecision('{"thought":"x","action":{"type":"teleport"}}');
  assert.ok(!schema.ok && schema.reason === "schema");

  const missing = parseDecision('{"thought":"x","action":{"type":"fill","ref":"e1"}}');
  assert.ok(!missing.ok && missing.reason === "schema" && /text/.test(missing.message));
});

test("ActionSchema: 既定値と範囲", () => {
  assert.deepEqual(ActionSchema.parse({ type: "ls" }), { type: "ls", path: "~" });
  assert.deepEqual(ActionSchema.parse({ type: "wait" }), { type: "wait", minutes: 5 });
  assert.throws(() => ActionSchema.parse({ type: "wait", minutes: 500 }));
  assert.equal(ActionSchema.parse({ type: "send_mail", to: "a@b.test", subject: "s", body: "b" }).type, "send_mail");
});

test("durationMs: LLM の待ちは入れず、操作ごとの論理時間だけ", () => {
  assert.equal(durationMs({ type: "finish" }), 0);
  assert.equal(durationMs({ type: "wait", minutes: 10 }), 10 * 60_000);
  assert.ok(durationMs({ type: "write_file", path: "/x", content: "あ".repeat(100) }) > durationMs({ type: "write_file", path: "/x", content: "" }));
  assert.ok(durationMs({ type: "write_file", path: "/x", content: "あ".repeat(1_000_000) }) <= 210_000);
  assert.ok(durationMs({ type: "goto", url: "http://x" }) > durationMs({ type: "click", ref: "e1" }));
});

test("GUI の手: 読める・範囲を守る・論理時間がある", () => {
  const ok = parseDecision('{"thought":"表を開く","action":{"type":"gui_open","target":"/mnt/shared/supplies_october.ods"}}');
  assert.ok(ok.ok && ok.decision.action.type === "gui_open");
  assert.ok(isGuiAction({ type: "gui_save" }) && !isGuiAction({ type: "click", ref: "e1" }));
  assert.equal(ActionSchema.parse({ type: "gui_look" }).type, "gui_look");
  assert.throws(() => ActionSchema.parse({ type: "gui_look", max_nodes: 5 }));
  assert.throws(() => ActionSchema.parse({ type: "gui_click" }));
  assert.ok(!parseDecision('{"thought":"x","action":{"type":"gui_type"}}').ok);
  assert.ok(durationMs({ type: "gui_open", target: "/x.ods" }) > durationMs({ type: "gui_click", ref: "g1" }));
  assert.ok(durationMs({ type: "gui_type", text: "あ".repeat(1000) }) <= 94_000);
  assert.match(describeAction({ type: "gui_type", text: "1234" }), /gui_type|入力|1234/);
});

test("describeAction: token を伏せる", () => {
  assert.ok(!/abc123/.test(describeAction({ type: "goto", url: "http://pleiad:7420/?token=abc123" })));
  assert.match(describeAction({ type: "send_mail", to: ["a@b.test", "c@d.test"], subject: "件名", body: "b" }), /a@b\.test,c@d\.test/);
});

test("MAIL_RE", () => {
  assert.ok(MAIL_RE.test("tanaka@example.test"));
  assert.ok(!MAIL_RE.test("田中さん"));
  assert.ok(!MAIL_RE.test("a@b"));
  assert.ok(!MAIL_RE.test("a b@c.test"));
});

test("screenSignature: 入力値・属性が変わっても同じ画面、見出しやボタンが変わると別の画面", () => {
  const a = `- heading "設定" [level=1]\n- button "保存" [ref=e3]\n- textbox "名前": 田中`;
  const b = `- heading "設定" [level=1]\n- button "保存" [ref=e9] [disabled]\n- textbox "名前": 佐藤`;
  const c = `- heading "設定" [level=1]\n- button "キャンセル" [ref=e3]`;
  assert.equal(screenSignature("http://x/a?token=1", a), screenSignature("http://x/a?token=2", b));
  assert.notEqual(screenSignature("http://x/a", a), screenSignature("http://x/a", c));
  assert.notEqual(screenSignature("http://x/a", a), screenSignature("http://x/b", a));
});

test("renderTemplate / pickMailId / pickUrl", () => {
  assert.equal(renderTemplate("開く: {{service.pleiad.url}} と {{service.zzz.url}}", { pleiad: "http://pleiad:7420/?token=t" }), "開く: http://pleiad:7420/?token=t と {{service.zzz.url}}");
  const inbox = "- [m1] 2026 from: a@b.test 件名: Pleiad のご案内\n- [m2] 2026 from: c@d.test 件名: 定例会議の案内文の作成";
  assert.equal(pickMailId(inbox, /定例会議/), "m2");
  assert.equal(pickMailId(inbox, /存在しない/), "unknown");
  assert.equal(pickUrl("URL は http://pleiad:7420/?token=ab12-cd です。"), "http://pleiad:7420/?token=ab12-cd");
  assert.equal(pickUrl("URL なし"), "http://pleiad:7420/");
});
