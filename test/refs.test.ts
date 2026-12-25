// workstation/refs.mjs（ref の探し直しの純粋な部分）の試験。ブラウザーは使わない。
// 試験は dist/test/ にビルドされて走るので、workstation/ へは dist から見た相対パスで読む。
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const refsPath = path.resolve(import.meta.dirname, "..", "..", "workstation", "refs.mjs");
const { buildRefTable, pickRecovered } = (await import(pathToFileURL(refsPath).href)) as {
  buildRefTable: (raw: string) => Map<string, { role: string; name: string | null; nth: number }>;
  pickRecovered: (meta: { name: string | null; nth: number } | undefined, n: number) => number | null;
};

const SNAP = [
  "- generic [active] [ref=e1]:",
  '  - banner [ref=e2]:',
  '    - button "通知" [ref=e3] [cursor=pointer]',
  '    - button "ログイン" [ref=e4] [cursor=pointer]',
  '  - dialog "Pleiad へようこそ" [ref=e5]:',
  '    - button "閉じる" [ref=e6]',
  '    - button "閉じる" [ref=e7]',
  '    - textbox "メッセージ \\"本文\\"" [ref=e8]',
  "    - paragraph [ref=e9]: ここは名前の無い要素",
].join("\n");

test("buildRefTable: role と name を取り、名前の無い要素は name=null", () => {
  const t = buildRefTable(SNAP);
  assert.deepEqual(t.get("e3"), { role: "button", name: "通知", nth: 0 });
  assert.deepEqual(t.get("e4"), { role: "button", name: "ログイン", nth: 0 });
  assert.equal(t.get("e1")?.name, null);
  assert.equal(t.get("e9")?.name, null);
  assert.equal(t.get("e5")?.role, "dialog");
});

test("buildRefTable: 同じ役割・同じ名前は出てきた順に nth を振る", () => {
  const t = buildRefTable(SNAP);
  assert.equal(t.get("e6")?.nth, 0);
  assert.equal(t.get("e7")?.nth, 1);
});

test("buildRefTable: 名前の中のエスケープされた引用符を戻す", () => {
  const t = buildRefTable(SNAP);
  assert.equal(t.get("e8")?.name, 'メッセージ "本文"');
});

test("buildRefTable: iframe の中の ref（f1e12 の形）も表に入れる", () => {
  const t = buildRefTable('- treeitem "接続の確認" [ref=f1e66]\n- button "送信" [ref=e3]');
  assert.deepEqual(t.get("f1e66"), { role: "treeitem", name: "接続の確認", nth: 0 });
  assert.equal(t.get("e3")?.name, "送信");
});

test("buildRefTable: ref の無い行・空の入力は無視する", () => {
  assert.equal(buildRefTable("").size, 0);
  assert.equal(buildRefTable('- text: ただの文字\n- button "x"').size, 0);
});

test("pickRecovered: 1 つなら迷わず選ぶ。複数なら snapshot のときの順番が今も有効なときだけ", () => {
  assert.equal(pickRecovered({ name: "ログイン", nth: 0 }, 1), 0);
  assert.equal(pickRecovered({ name: "ログイン", nth: 0 }, 3), 0);
  assert.equal(pickRecovered({ name: "閉じる", nth: 1 }, 2), 1);
  assert.equal(pickRecovered({ name: "閉じる", nth: 2 }, 2), null, "順番が今の個数を超えたら選ばない");
  assert.equal(pickRecovered({ name: "ログイン", nth: 0 }, 0), null, "今の画面に無ければ選ばない");
});

test("pickRecovered: 名前の無い要素・表に無い ref は探し直さない（別の要素を押す事故を避ける）", () => {
  assert.equal(pickRecovered({ name: null, nth: 0 }, 1), null);
  assert.equal(pickRecovered(undefined, 1), null);
});
