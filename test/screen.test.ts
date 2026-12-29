// workstation/screen.mjs（画面の見え方の組み直しと、操作の結果の正直さ）の試験。
// 純粋な部分は文字だけで、ブラウザーに触る部分はホストに入っている Chrome（scripts/ui-lib.mjs と同じ探し方）で確かめる。
// Chrome が無い環境では、ブラウザーの試験だけ飛ばす。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";

const screenPath = path.resolve(import.meta.dirname, "..", "..", "workstation", "screen.mjs");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const S = (await import(pathToFileURL(screenPath).href)) as any;

// Phase 2c B trial-05 の 17 手目の画面（Pleiad の最初の画面）を縮めたもの
const BEFORE = [
  "- generic [ref=e1]:",
  "  - complementary [ref=e2]:",
  '    - button "設定" [ref=e80]',
  '  - dialog "Pleiad へようこそ" [ref=e84]:',
  '    - heading "Pleiad へようこそ" [active] [level=2] [ref=e87]',
  '    - button "会話を始める" [ref=e112]',
  "  - main [ref=e113]:",
  '    - textbox "メッセージ" [ref=e141]:',
  "      - /placeholder: Ctrl+Enter で送信",
  "      - text: Ctrl+Enter で送信",
  '    - button "送信（Ctrl+Enter）" [ref=e160]',
].join("\n");

describe("composeScreen（文字だけ）", () => {
  test("手前の窓を先に出し、後ろの画面は番号を外して後ろに置く", () => {
    const echoes = S.placeholderEchoes(BEFORE.split("\n"));
    assert.equal(echoes.length, 1);
    assert.equal(echoes[0].ref, "e141");
    const out: string = S.composeScreen(BEFORE, { top: { name: "Pleiad へようこそ", alpha: 0.5, light: false, blur: false, line: 3 }, emptyFields: echoes });
    const lines = out.split("\n");
    assert.match(lines[0], /画面の手前に「Pleiad へようこそ」の窓が開いています。後ろの画面は暗くなっていて、押したり入力したりできません/);
    assert.equal(lines[1], '- dialog "Pleiad へようこそ" [ref=e84]:');
    assert.equal(lines[3], '  - button "会話を始める" [ref=e112]');
    const back = out.slice(out.indexOf("［ここから後ろの画面"));
    assert.ok(back.includes('textbox "メッセージ"'));
    assert.ok(!/\[ref=/.test(back), "後ろの画面に番号が残っている");
    // 空の欄の薄い字は、中身の text として出さない。欄の行に「空」と、薄い字の案内を書く（Phase 3e）
    assert.ok(!/- text: Ctrl\+Enter で送信/.test(out));
    assert.ok(out.includes('- textbox "メッセージ" （空。薄い字で「Ctrl+Enter で送信」と表示）'), out);
    assert.ok(!/\/placeholder/.test(out), "案内の行が二重に残っている");
    // 答え・ヒントは書かない
    assert.ok(!/閉じて|閉じる|から入力|押してください/.test(lines[0]));
  });

  test("後ろの見た目を確かめられないときは、暗さや白さを書かない", () => {
    const out: string = S.composeScreen(BEFORE, { top: { name: "確認", alpha: 0, light: false, blur: false, line: 3 } });
    const first = out.split("\n")[0];
    assert.equal(first, "［画面の手前に「確認」の窓が開いています。後ろの画面は押したり入力したりできません］");
    assert.ok(!/暗く|白っぽく|ぼやけ|見えていますが/.test(first), first);
  });

  test("手前の窓が無ければ、並びはそのまま", () => {
    assert.equal(S.composeScreen(BEFORE, {}), BEFORE);
  });

  test("inert の部分は根に印を付け、中の番号を外す", () => {
    const out: string = S.composeScreen(BEFORE, { inertLines: [6] });
    assert.ok(out.includes("  - main [反応しない]:"));
    assert.ok(out.includes('    - textbox "メッセージ":'));
    assert.ok(out.includes('[ref=e112]'), "inert の外の番号は残る");
  });

  test("空の印の文言: 案内が無ければ（空）、あれば薄い字の案内を添える（長い案内は詰める）", () => {
    assert.equal(S.emptyMark(""), "（空）");
    assert.equal(S.emptyMark(null), "（空）");
    assert.equal(S.emptyMark("  例:  ノートPC 1台 "), "（空。薄い字で「例: ノートPC 1台」と表示）");
    const long = S.emptyMark("あ".repeat(80));
    assert.ok(long.includes(`「${"あ".repeat(60)}…」`), long);
  });

  test("値の無い欄の行に（空）。値のある欄・パスワードの欄には付けない", () => {
    const snap = [
      "- main [ref=e1]:",
      '  - textbox "件名" [ref=e2]',
      '  - textbox "品目" [ref=e3]:',
      "    - /placeholder: 例: ノートPC 1台",
      '  - textbox "申請者" [ref=e4]: 遠藤 沙織',
      '  - textbox "暗証" [ref=e5]: abc123',
    ].join("\n");
    // readScreen と同じ組み方: 木の欄の行に、ページで読んだ値（パスワードは伏せ字）を足す
    const read: Record<string, { value: string; secret: boolean; phAttr: string | null }> = {
      e2: { value: "", secret: false, phAttr: null },
      e3: { value: "", secret: false, phAttr: "例: ノートPC 1台" },
      e4: { value: "遠藤 沙織", secret: false, phAttr: null },
      e5: { value: "••••••", secret: true, phAttr: null },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fields = S.fieldLines(snap.split("\n")).map((f: any) => ({ ...f, ...read[f.ref] }));
    assert.equal(fields.length, 4);
    const out: string = S.composeScreen(snap, { fields });
    assert.ok(out.includes('  - textbox "件名" [ref=e2] （空）'), out);
    assert.ok(out.includes('  - textbox "品目" [ref=e3] （空。薄い字で「例: ノートPC 1台」と表示）'), out);
    assert.ok(!/\/placeholder/.test(out), out);
    assert.ok(out.includes('  - textbox "申請者" [ref=e4]: 遠藤 沙織'), out);
    assert.ok(!/申請者.*（空/.test(out), out);
    assert.ok(!/暗証.*（空/.test(out), out);
    assert.ok(!out.includes("abc123"), "パスワードの値が出ている");
    assert.ok(out.includes('  - textbox "暗証" [ref=e5]: ••••••'), out);
  });

  test("消えた知らせを頭に出す", () => {
    const out: string = S.composeScreen("- main [ref=e1]", { faded: ["保存しました"] });
    assert.equal(out.split("\n")[0], "［少し前に画面に出て、今は消えている知らせ:「保存しました」］");
  });
});

describe("選択の一覧と日付の欄（文字だけ）", () => {
  const items = [
    { label: "選んでください", value: "", disabled: false },
    { label: "消耗品", value: "a", disabled: false },
    { label: "事務用の消耗品", value: "b", disabled: false },
    { label: "廃止", value: "c", disabled: true },
  ];
  test("項目の文字の一致、値の一致、1 件だけの部分一致の順で選ぶ。無ければ選べる項目を返す", () => {
    assert.deepEqual(S.pickOptions(items, ["消耗品"], false), [1]);
    assert.deepEqual(S.pickOptions(items, ["b"], false), [2]);
    assert.deepEqual(S.pickOptions(items, ["事務用"], false), [2]);
    assert.throws(() => S.pickOptions(items, ["消耗"], false), /「消耗」という項目は一覧にありません。選べる項目: 選んでください、消耗品、事務用の消耗品/);
    assert.throws(() => S.pickOptions(items, ["廃止"], false), /今は選べない項目/);
    assert.throws(() => S.pickOptions(items, ["消耗品", "b"], false), /1 つだけ/);
    assert.deepEqual(S.pickOptions(items, ["消耗品", "b"], true), [1, 2]);
  });

  test("日付・時刻・数は、人の書き方を欄の受け取る形にする", () => {
    assert.equal(S.normalizeInput("date", "2027/1/5"), "2027-01-05");
    assert.equal(S.normalizeInput("date", "２０２７年１月５日"), "2027-01-05");
    assert.equal(S.normalizeInput("time", "9時30分"), "09:30");
    assert.equal(S.normalizeInput("month", "2027/1"), "2027-01");
    assert.equal(S.normalizeInput("datetime-local", "2027/1/5 9:30"), "2027-01-05T09:30");
    assert.equal(S.normalizeInput("number", "１,２００"), "1200");
    assert.equal(S.normalizeInput("text", "2027/1/5"), "2027/1/5");
    assert.equal(S.normalizeInput("date", ""), "");
    assert.throws(() => S.normalizeInput("date", "来週の月曜"), /日付の欄です。2027-01-05 の形で入れてください/);
  });

  test("長い選択の一覧は、先頭と選ばれている項目だけ残す。番号のある項目（画面に出ている一覧）はまとめない", () => {
    const many = Array.from({ length: 100 }, (_, i) => `  - option "項目${i}"${i === 90 ? " [selected]" : ""}`);
    const out: string = S.trimSnapshot(['- combobox "地域" [ref=e1]:', ...many, '- button "保存" [ref=e2]'].join("\n"));
    const lines = out.split("\n");
    assert.equal(lines.length, 1 + 40 + 1 + 1 + 1);
    assert.ok(out.includes('- option "項目90" [selected]'));
    assert.ok(out.includes("ほか 59 件の項目"), out);
    assert.equal(lines.at(-1), '- button "保存" [ref=e2]');
    const shown = Array.from({ length: 50 }, (_, i) => `  - option "行${i}" [ref=e${i + 10}]`).join("\n");
    assert.equal(S.trimSnapshot(shown), shown);
  });

  test("長すぎる画面は、中身の無い入れ物を省き、それでも超えれば末尾の送信ボタンを残して中ほどを省く", () => {
    const tools = (n: number) => Array.from({ length: n }, (_, i) => `    - button "装飾の道具 ${i}" [ref=e${i + 100}]`);
    const short = ['- generic [ref=e1]:', '  - button "保存" [ref=e2] [cursor=pointer]', "  - log [ref=e3]"].join("\n");
    assert.equal(S.trimSnapshot(short), short.replace(" [cursor=pointer]", ""), "収まる画面は変えない");

    const wrappers = Array.from({ length: 400 }, (_, i) => `  - generic [ref=e${i + 1000}]:`);
    const clickable = "  - generic [ref=e9] [cursor=pointer]:";
    const folded: string = S.trimSnapshot([...wrappers, clickable, "  - log [ref=e3]", '  - button "送信" [ref=e2]'].join("\n"));
    assert.equal(folded, ['  - generic [ref=e9]:', '  - button "送信" [ref=e2]'].join("\n"));

    const long: string = S.trimSnapshot(['- textbox "件名" [ref=e1]', ...tools(600), '- button "送信" [ref=e2]'].join("\n"));
    assert.ok(long.startsWith('- textbox "件名" [ref=e1]\n'), long.slice(0, 200));
    assert.ok(long.endsWith('- button "送信" [ref=e2]'), long.slice(-200));
    assert.ok(long.includes("…(中ほどは省略)"));
    assert.ok(long.length <= 9100 && long.split("\n").length <= 451, String(long.length));
  });

  test("位置の印: 引用符で包まれた行でも位置を読み、box の字は画面の文に残さない", () => {
    const leaf = `- 'button "09:06:13 · 「例: 2027-01-05」の欄に「2027-01-06」と入れた" [ref=e20] [cursor=pointer] [box=-4276,211,19,34]'`;
    const container = `- 'button "警告 件名: あり" [ref=e21] [box=1,2,30,40]':`;
    const { text, boxes } = S.splitBoxes([leaf, container].join("\n"));
    assert.deepEqual(boxes.get("e20"), [-4276, 211, 19, 34]);
    assert.deepEqual(boxes.get("e21"), [1, 2, 30, 40]);
    assert.equal(text, [
      `- 'button "09:06:13 · 「例: 2027-01-05」の欄に「2027-01-06」と入れた" [ref=e20] [cursor=pointer]'`,
      `- 'button "警告 件名: あり" [ref=e21]':`,
    ].join("\n"));
  });

  test("上限を超えるとき: 画面外を先に落とし、同じ親の似た行の多い所を間引いて下の帯を残す", () => {
    const rows = Array.from({ length: 200 }, (_, i) => `    - button "装飾の道具（色と太さを切り替える） ${i}" [ref=e${100 + i}] [cursor=pointer] [box=${20 + i * 4},120,20,24]`);
    const outside = Array.from({ length: 8 }, (_, i) => `    - button "画面外の道具（色と太さと形を切り替える） ${i}" [ref=e${700 + i}] [cursor=pointer] [box=${-500 - i * 120},120,100,24]`);
    const snapshot = [
      "- generic [ref=e1] [box=0,0,1280,800]:",
      "  - generic [ref=e2] [box=0,40,1280,700]:",
      ...rows,
      ...outside,
      '  - textbox "件名" [ref=e800] [box=20,700,200,24]: 入力途中',
      '  - tab "申請" [ref=e801] [box=230,700,100,24]',
      '  - option "選ばれた項目" [selected] [ref=e802] [box=340,700,160,24]',
      "  - contentinfo [ref=e900] [box=0,760,1280,40]:",
      '    - button "前のイベント" [ref=e901] [cursor=pointer] [box=8,766,28,28]',
      '    - button "再生 / 停止" [ref=e902] [cursor=pointer] [box=38,766,70,28]',
      '    - tablist "試行" [ref=e903] [box=488,766,160,28]:',
      '      - tab "#1" [selected] [ref=e904] [cursor=pointer] [box=490,768,38,24]',
    ].join("\n");
    const { text, boxes } = S.splitBoxes(snapshot);
    const omitted: { unit: string; start: number; end: number }[] = [];
    const out: string = S.trimSnapshot(text, { boxes, viewport: { width: 1280, height: 800 }, omitted });
    assert.ok(omitted.length && omitted.every(x => x.unit === "line" && x.start < x.end));
    assert.ok(out.length <= 9000 && out.split("\n").length <= 450, `${out.length} chars / ${out.split("\n").length} lines`);
    // 省略の知らせには先頭の行の名前が出るので、操作の番号で見る
    assert.ok(!/\[ref=e70\d\]/.test(out), "画面の外の部品が先に残っている");
    assert.ok((out.match(/装飾の道具/g) ?? []).length < 200, "似た行が間引かれていない");
    assert.ok(out.includes("…(中ほどは省略)"), out);
    assert.ok(out.includes('textbox "件名" [ref=e800]: 入力途中'), "入力途中の欄が落ちた");
    assert.ok(out.includes('tab "申請" [ref=e801]'), "タブが落ちた");
    assert.ok(out.includes('option "選ばれた項目" [selected] [ref=e802]'), "選ばれている項目が落ちた");
    assert.ok(out.includes('button "再生 / 停止" [ref=e902]'), "下の帯の再生ボタンが落ちた");
    assert.ok(out.includes('tab "#1" [selected] [ref=e904]'), "下の帯の回の切り替えが落ちた");
  });

  test("上限を超えるとき: 手前に開いた窓は、似た行を間引くより先に残す", () => {
    const rows = Array.from({ length: 200 }, (_, i) => `    - button "装飾の道具（色と太さを切り替える） ${i}" [ref=e${100 + i}] [cursor=pointer] [box=${20 + i * 4},120,20,24]`);
    const snapshot = [
      "- generic [ref=e1] [box=0,0,1280,800]:",
      "  - generic [ref=e2] [box=0,40,1280,700]:",
      ...rows,
      '  - dialog "確認" [ref=e850] [box=400,200,300,200]:',
      '    - button "はい" [ref=e851] [cursor=pointer] [box=500,300,80,28]',
      "  - contentinfo [ref=e900] [box=0,760,1280,40]:",
      '    - button "再生 / 停止" [ref=e902] [cursor=pointer] [box=38,766,70,28]',
    ].join("\n");
    const { text, boxes } = S.splitBoxes(snapshot);
    const out: string = S.trimSnapshot(text, { boxes, viewport: { width: 1280, height: 800 } });
    assert.ok(out.includes('dialog "確認" [ref=e850]'), "手前の窓が落ちた");
    assert.ok(out.includes('button "はい" [ref=e851]'), "手前の窓の操作が落ちた");
    assert.ok(out.includes('button "再生 / 停止" [ref=e902]'), "下の帯が落ちた");
  });

  test("上限を超えるとき: 名前に「: 」がある窓も手前の窓として残す。似た行の入れ物ごと間引く", () => {
    const rows = Array.from({ length: 150 }, (_, i) => [
      `    - listitem [ref=e${100 + i * 2}] [box=20,120,600,20]:`,
      `      - button "記録 ${i} の行" [ref=e${101 + i * 2}] [cursor=pointer] [box=20,120,200,20]`,
    ].join("\n"));
    const snapshot = [
      "- generic [ref=e1] [box=0,0,1280,800]:",
      "  - list [ref=e2] [box=0,40,1280,700]:",
      ...rows,
      `  - 'dialog "確認: 削除" [ref=e850] [box=400,200,300,200]':`,
      '    - button "はい" [ref=e851] [cursor=pointer] [box=500,300,80,28]',
    ].join("\n");
    const { text, boxes } = S.splitBoxes(snapshot);
    const out: string = S.trimSnapshot(text, { boxes, viewport: { width: 1280, height: 800 } });
    assert.ok(out.includes('button "はい" [ref=e851]'), "手前の窓の操作が落ちた");
    assert.ok(out.includes("記録 0 の行") && out.includes("記録 149 の行"), "並びの両端が残っていない");
    assert.ok(!out.includes("記録 75 の行"), "中ほどが間引かれていない");
    assert.equal((out.match(/^ *- listitem/gm) ?? []).length, (out.match(/の行"/g) ?? []).length, "行の入れ物と中身が揃っていない");
  });

  test("上限を超えるとき: 本文を抱えた長い 1 行は、短い行の並びを押し出さない", () => {
    const rows = Array.from({ length: 20 }, (_, i) => `    - button "課題 ${i}" [ref=e${100 + i}] [cursor=pointer] [box=20,120,200,20]`);
    const snapshot = [
      "- generic [ref=e1] [box=0,0,1280,800]:",
      `  - generic [ref=e2] [box=0,40,1280,300]: ${"長い本文。".repeat(1780)}`,
      "  - list [ref=e3] [box=0,340,1280,400]:",
      ...rows,
    ].join("\n");
    const { text, boxes } = S.splitBoxes(snapshot);
    const out: string = S.trimSnapshot(text, { boxes, viewport: { width: 1280, height: 800 } });
    assert.equal((out.match(/button "課題/g) ?? []).length, 20, out);
    assert.ok(out.length < 2000, "長い行が残っている"); // 省略の知らせには先頭の数十字だけ出る
  });

  test("上限に収まる画面は、位置の印が消えるほかは変わらない", () => {
    const lines = [
      "- generic [ref=e1] [box=0,0,1280,800]:",
      `  - 'button "件名: あり" [ref=e2] [box=1,2,30,40]'`,
      '  - textbox "件名" [ref=e3] [box=20,700,200,24]: 入力途中',
      '  - button "画面外" [ref=e4] [box=-500,0,30,40]',
    ];
    const { text, boxes } = S.splitBoxes(lines.join("\n"));
    const out = S.trimSnapshot(text, { boxes, viewport: { width: 1280, height: 800 } });
    assert.equal(out, lines.join("\n").replace(/ \[box=[^\]]*\]/g, ""));
  });
});

const EXE = [
  process.env.WORLDSIM_CHROME,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((p) => p && fs.existsSync(p));

describe("ブラウザーで（ホストの Chrome）", { skip: EXE ? false : "Chrome が見つからない" }, () => {
  let browser: Browser;
  let page: Page;
  before(async () => {
    browser = await chromium.launch({ executablePath: EXE, headless: true });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "ja-JP" });
    await ctx.addInitScript(S.liveRegionWatcher);
    page = await ctx.newPage();
  });
  after(async () => {
    await browser?.close();
  });

  const open = async (body: string) => {
    await page.goto(`data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html lang="ja"><body>${body}</body></html>`)}`);
    await page.waitForTimeout(100);
  };
  const refOf = (snap: string, re: RegExp) => {
    const line = snap.split("\n").find((l) => re.test(l));
    assert.ok(line, `${re} の行が無い:\n${snap}`);
    return /\[ref=((?:f\d+)?e\d+)\]/.exec(line)![1];
  };
  const loc = (ref: string) => page.locator(`aria-ref=${ref}`);
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
      return "OK";
    } catch (e) {
      return (e as { code?: string }).code ?? String(e);
    }
  };

  test("押す対象は表示文字で呼び、文字がないときは説明を使う", async () => {
    const row = "申請番号 42 " + "詳細".repeat(40);
    await open(`
      <button title="説明">保存</button>
      <a href="#" title="説明">戻る</a>
      <button role="tab" title="終了">#2</button>
      <button title="閉じる"><svg width="16" height="16"></svg></button>
      <button aria-label="次へ" title="説明">→</button>
      <div role="button" title="開く"><span>${row}</span></div>
      <select title="色"><option>青</option></select>`);
    const names = [];
    for (const target of await page.locator("button, a, [role=button], select").all()) {
      names.push((await S.preflight(target, "click")).name);
    }
    assert.deepEqual(names, ["保存", "戻る", "#2", "閉じる", "次へ", row.slice(0, 60) + "…", "色"]);
  });

  test("画面の目印は、押せる物と見出しの変化だけを拾い、見ていた画面の番号を無効にしない", async () => {
    await open(`<h1>作成</h1><p id="n">0 秒</p><button id="go">始める</button><button hidden>隠れた物</button><div id="out"></div>`);
    const marks = () => page.evaluate(S.screenMarks) as Promise<string>;
    const ref = refOf(await snapshot(), /button "始める"/);
    const first = await marks();
    assert.deepEqual(first.split("\n").slice(1), ["h1 作成", "button 始める"]);
    await page.evaluate(() => { document.getElementById("n")!.textContent = "1 秒"; });
    assert.equal(await marks(), first);
    await page.evaluate(() => { (document.getElementById("go") as HTMLButtonElement).disabled = true; });
    const pressed = await marks();
    assert.notEqual(pressed, first);
    await page.evaluate(() => { document.getElementById("out")!.innerHTML = "<button>開く</button>"; });
    assert.notEqual(await marks(), pressed);
    assert.equal(await loc(ref).innerText(), "始める");
  });

  const snapshot = async (): Promise<string> => {
    const { text: raw, boxes } = S.splitBoxes(await page.ariaSnapshot({ mode: "ai", boxes: true }));
    assert.doesNotMatch(raw, /\[box=/);
    const screen = await S.readScreen(page, raw);
    const text = S.trimSnapshot(screen.text, { ...screen, boxes });
    assert.ok(text.length <= 9000 && text.split("\n").length <= 450);
    return text;
  };

  test("長い画面でも手前の一覧・窓・ポップアップとスクロール先が読める", async () => {
    const pad = "<p>前後の文章</p>".repeat(400);
    await open(`${pad}<h2>中間地点</h2><a href="#">表示中のリンク</a>
      <select><option>既定値</option></select>
      <div role="listbox"><div role="option">候補の名前</div></div>
      <dialog open><button>窓の操作</button></dialog>
      <div popover><button>手前の操作</button></div>
      ${pad}<h2>末尾の目印</h2>${pad}
      <script>document.querySelector("[popover]").showPopover()</script>`);
    const first = await snapshot();
    assert.match(first, /候補の名前/);
    assert.match(first, /窓の操作/);
    assert.match(first, /手前の操作/);
    assert.doesNotMatch(first, /表示中のリンク/);
    await page.locator("h2").first().evaluate(el => el.scrollIntoView({ block: "center" }));
    const next = await snapshot();
    assert.match(next, /link "表示中のリンク" \[ref=(?:f\d+)?e\d+\]/);
    assert.match(next, /省略.*末尾の目印.*スクロール/);
    assert.match(next, /手前の操作/);
  });

  test("fill は部品のある編集欄で選択範囲を置き換えず、末尾の札の外に書き足す", async () => {
    await open('<div role="textbox" contenteditable>本文<img alt="添付"><span contenteditable="false">@相手</span></div>');
    const box = loc(refOf(await page.ariaSnapshot({ mode: "ai" }), /textbox/));
    await box.selectText();
    const before = await S.preflight(box, "fill");
    assert.match(await S.fillField(box, "追記", before.value, null), /末尾に書き足しました/);
    assert.equal(await box.innerHTML(), '本文<img alt="添付"><span contenteditable="false">@相手</span>追記');
    assert.equal(await code(S.fillField(box, "", null, null)), "VALUE_NOT_SET");
    assert.equal(await box.innerText(), "本文@相手追記");
  });

  test("fill 後に画像だけが消えた場合も人物に伝える", async () => {
    await open('<div contenteditable oninput="this.querySelector(\'img\').remove()"><img alt="絵文字"></div>');
    const box = page.locator("div");
    assert.match(await S.fillField(box, "本文", "", null), /部品が消えた/);
    assert.equal(await box.innerText(), "本文");
  });

  test("普通の欄や文字の装飾だけの編集欄では fill が置き換える", async () => {
    await open('<input value="前"><textarea>前</textarea><div contenteditable><p><strong>前</strong></p></div>');
    for (const tag of ["input", "textarea", "div"]) {
      const box = page.locator(tag);
      assert.equal(await S.fillField(box, "後", "前", null), null);
      assert.equal(tag === "div" ? await box.innerText() : await box.inputValue(), "後");
    }
  });

  test("入力欄に並んだ札を再掲せず、本当に二つある札と入力途中の文字は残す", async () => {
    await open('<div role="textbox" contenteditable><button>札甲</button><button>札乙</button><button>札乙</button>続き</div>');
    const text = await snapshot();
    assert.equal(text.match(/札甲/g)?.length, 1);
    assert.equal(text.match(/札乙/g)?.length, 2);
    assert.equal(text.match(/続き/g)?.length, 1);
    assert.match(text, /button "札甲" \[ref=(?:f\d+)?e\d+\]/);
  });

  test("showModal の窓: 手前に窓・後ろは番号なし。後ろの欄への fill と click は INERT で断る", async () => {
    await open(`
      <main><h1>受信箱</h1><textarea aria-label="メッセージ"></textarea><button>送信</button></main>
      <dialog id="d" aria-labelledby="t"><h2 id="t">ようこそ</h2><p>はじめに設定を選びます。</p><button>始める</button></dialog>
      <script>document.getElementById("d").showModal()</script>`);
    const raw = await page.ariaSnapshot({ mode: "ai" });
    // 生の snapshot は、窓と後ろの欄を同じ並びで出す（直す前の歪み）
    assert.match(raw, /textbox "メッセージ" \[ref=(f\d+)?e\d+\]/);
    const { text, layers } = await S.readScreen(page, raw);
    assert.equal(layers.top.kind, "native");
    assert.equal(layers.top.name, "ようこそ");
    const lines = text.split("\n");
    assert.match(lines[0], /^［画面の手前に「ようこそ」の窓が開いています。後ろの画面は少し暗くなっていて、押したり入力したりできません］$/);
    assert.match(lines[1], /^- dialog "ようこそ" \[ref=(f\d+)?e\d+\]/);
    assert.match(text, /button "始める".* \[ref=(f\d+)?e\d+\]/);
    const back = text.slice(text.indexOf("［ここから後ろの画面"));
    assert.match(back, /textbox "メッセージ"/);
    assert.ok(!/\[ref=/.test(back));

    const box = refOf(raw, /textbox "メッセージ"/);
    // Playwright だけでは、inert の欄への fill が成功で返る（文字はどこにも入らない）
    assert.equal(await code(loc(box).fill("テスト", { timeout: 3000 })), "OK");
    assert.equal(await loc(box).inputValue(), "");
    // 直した後は、押す前に断る
    const err = await S.preflight(loc(box), "fill").catch((e: Error) => e);
    assert.equal((err as { code: string }).code, "INERT");
    assert.equal((err as Error).message, "入力できませんでした（画面の手前に「ようこそ」の窓が開いていて、後ろの画面は反応しません）");
    assert.equal(await code(S.preflight(loc(refOf(raw, /button "送信"/)), "click")), "INERT");
    // 窓の中のボタンは押せる
    assert.equal(await code(S.preflight(loc(refOf(raw, /button "始める"/)), "click")), "OK");
  });

  test("透明な ::backdrop の窓: 暗いとは書かず、押せないことだけを書く", async () => {
    await open(`
      <style>dialog::backdrop{background:transparent}</style>
      <main><h1>受信箱</h1><button>送信</button></main>
      <dialog id="d" aria-labelledby="t"><h2 id="t">確認</h2><button>はい</button></dialog>
      <script>document.getElementById("d").showModal()</script>`);
    const raw = await page.ariaSnapshot({ mode: "ai" });
    const { text, layers } = await S.readScreen(page, raw);
    assert.equal(layers.top.kind, "native");
    assert.equal(text.split("\n")[0], "［画面の手前に「確認」の窓が開いています。後ろの画面は押したり入力したりできません］");
  });

  test("覆われたボタン: 押す前に CLICK_INTERCEPTED と、覆っている物の名前を返す", async () => {
    await open(`
      <button id="b" style="position:absolute;left:40px;top:40px;width:120px;height:40px">保存</button>
      <div style="position:fixed;left:0;top:0;width:400px;height:200px;background:#fff">
        <p>お知らせ: 明日は点検のため止まります</p></div>`);
    const raw = await page.ariaSnapshot({ mode: "ai" });
    const t0 = Date.now();
    const err = await S.preflight(loc(refOf(raw, /button "保存"/)), "click").catch((e: Error) => e);
    assert.equal((err as { code: string }).code, "CLICK_INTERCEPTED");
    assert.match((err as Error).message, /^押せませんでした（手前に「お知らせ: 明日は点検のため止まります」の部品が重なっています）$/);
    assert.ok(Date.now() - t0 < 4500, "5 秒の待ちより先に断る");
  });

  test("inert の部分: 印が付き、fill は INERT で断る", async () => {
    await open(`<section aria-label="入力"><input aria-label="名前"></section><div inert><label>電話<input aria-label="電話"></label></div>`);
    const raw = await page.ariaSnapshot({ mode: "ai" });
    const { text } = await S.readScreen(page, raw);
    assert.match(text, /\[反応しない\]/);
    assert.match(text, /textbox "名前" \[ref=(f\d+)?e\d+\]/);
    assert.ok(!/textbox "電話" \[ref=/.test(text), `inert の中に番号が残っている:\n${text}`);
    const err = await S.preflight(loc(refOf(raw, /textbox "電話"/)), "fill").catch((e: Error) => e);
    assert.equal((err as { code: string }).code, "INERT");
    assert.equal((err as Error).message, "入力できませんでした（その部分は押しても入力しても反応しません）");
  });

  test("入れた文字が入らない欄: VALUE_NOT_SET。違う中身になる欄は一言を返す", async () => {
    await open(`<input aria-label="消える" oninput="this.value=''"><input aria-label="大文字" oninput="this.value=this.value.toUpperCase()">`);
    const raw = await page.ariaSnapshot({ mode: "ai" });
    const a = loc(refOf(raw, /textbox "消える"/));
    const pre = await S.preflight(a, "fill");
    await a.fill("abc");
    const err = await S.verifyFill(a, "abc", pre.value, null).catch((e: Error) => e);
    assert.equal((err as { code: string }).code, "VALUE_NOT_SET");
    assert.equal((err as Error).message, "入力できませんでした（欄は空のままです）");
    const b = loc(refOf(raw, /textbox "大文字"/));
    await b.fill("abc");
    assert.equal(await S.verifyFill(b, "abc", "", null), "欄には「ABC」と入っています（入れた文字と違います）。");
  });

  test("contenteditable の空の欄: 薄い字の案内を中身として出さない。入れたら中身が出る", async () => {
    await open(`
      <style>[data-empty=true]::before{content:attr(placeholder);position:absolute;left:12px;top:9px;color:#999;pointer-events:none}</style>
      <div role="textbox" aria-label="メッセージ" contenteditable="true" data-empty="true" placeholder="Ctrl+Enter で送信"
        oninput="this.dataset.empty = this.textContent.trim() ? 'false' : 'true'"></div>`);
    const raw = await page.ariaSnapshot({ mode: "ai" });
    // 生の snapshot は、::before の薄い字を中身の text として出す（直す前の歪み）
    assert.match(raw, /- text: Ctrl\+Enter で送信/);
    const { text } = await S.readScreen(page, raw);
    assert.ok(!/- text: Ctrl\+Enter で送信/.test(text), `空の欄に案内が中身として出ている:\n${text}`);
    assert.match(text, /textbox "メッセージ" \[ref=(?:f\d+)?e\d+\] （空。薄い字で「Ctrl\+Enter で送信」と表示）/);
    const box = loc(refOf(raw, /textbox "メッセージ"/));
    await box.fill("会議の案内です");
    assert.equal(await S.verifyFill(box, "会議の案内です", "", null), null);
    const raw2 = await page.ariaSnapshot({ mode: "ai" });
    // 生の snapshot には、入れた文字が出ない（role=textbox の contenteditable の中の文字は出さない）
    assert.ok(!raw2.includes("会議の案内です"));
    const after = await S.readScreen(page, raw2);
    assert.match(after.text, /- text: "会議の案内です"/);
    assert.ok(!/placeholder|薄い字|（空/.test(after.text), `中身のある欄に薄い字の案内か空の印が出ている:\n${after.text}`);
  });

  test("行頭の「- 」を箇条書きに変える欄: 書式だけの違いは「入れた文字と違います」と言わない。中身が違えば言う", async () => {
    // Markdown のエディターの真似: 入った文字の行頭の「- 」「# 」を、箇条書き・見出しとして描き直す（innerText から記号が消える）
    await open(`
      <div role="textbox" aria-label="メッセージ" contenteditable="true" id="md"></div>
      <script>
        window.render = (s) => {
          const md = document.getElementById("md");
          md.innerHTML = "";
          for (const l of s.split("\\n")) {
            const m = /^- (.*)$/.exec(l), h = /^# (.*)$/.exec(l);
            const el = document.createElement(m ? "li" : h ? "h3" : "p");
            el.textContent = m ? m[1] : h ? h[1] : l;
            md.appendChild(el);
          }
        };
      </script>`);
    const raw = await page.ariaSnapshot({ mode: "ai" });
    const box = loc(refOf(raw, /textbox "メッセージ"/));
    const text = "# 定例会議\n条件:\n- 日時: 来週月曜 10:00〜11:00\n- 場所: **大会議室**";
    await page.evaluate((t) => (window as unknown as { render: (s: string) => void }).render(t), text);
    assert.equal(await S.verifyFill(box, text, "", null), null);
    await page.evaluate(() => (window as unknown as { render: (s: string) => void }).render("- 日時: 来週火曜"));
    assert.match(String(await S.verifyFill(box, "- 日時: 来週月曜", "", null)), /入れた文字と違います/);
  });

  test("パスワードの欄は伏せ字のまま。select は選ばれている項目", async () => {
    await open(`<input type="password" aria-label="合言葉"><select aria-label="部署"><option value="1">総務部</option><option value="2" selected>事業企画部</option></select>`);
    const raw = await page.ariaSnapshot({ mode: "ai" });
    const pw = loc(refOf(raw, /textbox "合言葉"/));
    await pw.fill("abc123");
    assert.equal(await S.verifyFill(pw, "abc123", "", null), null);
    const { text } = await S.readScreen(page, await page.ariaSnapshot({ mode: "ai" }));
    assert.ok(!text.includes("abc123"), text);
    assert.ok(!/- text: "2"/.test(text), text);
  });

  test("値の無い欄に（空）。薄い字だけの欄は案内を添える。値のある欄・パスワードの値は出さない（Phase 3e）", async () => {
    await open(`<form>
      <label>件名 <input name="t"></label>
      <label>品目 <input name="i" placeholder="例: ノートPC 1台"></label>
      <input name="q" type="search" placeholder="検索するキーワード">
      <label>申請者 <input name="a" value="遠藤 沙織"></label>
      <label>理由 <textarea name="r"></textarea></label>
      <label>メモ <textarea name="m">持ち込み用</textarea></label>
      <label>合言葉 <input type="password" name="pw"></label>
      <label>暗証 <input type="password" name="pw2" value="abc123"></label>
      <div role="textbox" aria-label="本文" contenteditable="true"></div>
      <label>空白だけ <input name="w" value="   "></label>
    </form>`);
    const { text } = await S.readScreen(page, await page.ariaSnapshot({ mode: "ai" }));
    const line = (re: RegExp) => text.split("\n").find((l: string) => re.test(l)) ?? "";
    assert.match(line(/textbox "件名"/), /\] （空）$/, text);
    assert.match(line(/textbox "品目"/), /\] （空。薄い字で「例: ノートPC 1台」と表示）$/, text);
    assert.match(line(/searchbox/), /（空。薄い字で「検索するキーワード」と表示）$/, text);
    assert.match(line(/textbox "理由"/), /\] （空）$/, text);
    assert.match(line(/textbox "合言葉"/), /\] （空）$/, text);
    assert.match(line(/textbox "本文"/), /\] （空）$/, text);
    assert.match(line(/textbox "空白だけ"/), /\] （空）/, text);
    assert.ok(!/申請者.*（空|メモ.*（空|暗証.*（空/.test(text), text);
    assert.match(text, /遠藤 沙織/);
    assert.match(text, /持ち込み用/);
    assert.ok(!text.includes("abc123"), "パスワードの値が出ている");
    assert.match(line(/textbox "暗証"/), /••••••/, text);
    assert.ok(!/\/placeholder|- text: 例: ノートPC/.test(text), `案内が中身として残っている:\n${text}`);
    // 入れると印が消える
    await loc(refOf(await page.ariaSnapshot({ mode: "ai" }), /textbox "件名"/)).fill("ノートPC の申請");
    const after = (await S.readScreen(page, await page.ariaSnapshot({ mode: "ai" }))).text;
    assert.ok(!/textbox "件名".*（空/.test(after), after);
  });

  test("入力欄の呼び方: 本当の名前を使い、薄い字は名前と区別する", async () => {
    await open(`
      <label for="receipt">領収書番号3</label><input id="receipt" placeholder="例: R-0000">
      <input aria-label="経費の日付" placeholder="例: 2027-01-05">
      <table>
        <tr><th colspan="3">明細</th></tr>
        <tr><th>品目</th><th>領収書番号4</th><th>操作</th></tr>
        <tr><td>文房具</td><td><input></td><td><button>削除</button></td></tr>
      </table>
      <input placeholder="例: 自由記述">
      <input>
    `);
    const raw = await page.ariaSnapshot({ mode: "ai" });
    const refs = raw.split("\n").flatMap((l) => {
      if (!/^\s*- '?(?:textbox|searchbox|combobox)\b/.test(l)) return [];
      return [/\[ref=((?:f\d+)?e\d+)\]/.exec(l)?.[1] ?? ""];
    }).filter(Boolean);
    assert.equal(refs.length, 5, raw);
    const targets = [] as { name?: string; placeholder?: string | null }[];
    for (const ref of refs) targets.push(await S.preflight(loc(ref), "fill"));
    assert.deepEqual(
      targets.map((t) => [t.name ?? "", t.placeholder ?? null]),
      [
        ["領収書番号3", "例: R-0000"],
        ["経費の日付", "例: 2027-01-05"],
        ["領収書番号4", null],
        ["", "例: 自由記述"],
        ["", null],
      ],
    );
    assert.equal(S.fieldTargetWords(targets[0]), "「領収書番号3」の欄");
    assert.equal(S.fieldTargetWords(targets[3]), "薄い字で「例: 自由記述」と表示されている欄");
    assert.equal(S.fieldTargetWords(targets[4]), "");

    // 表の中のボタンは、列の見出しではなくボタンの字で呼ぶ
    assert.equal((await S.preflight(loc(refOf(raw, /button "削除"/)), "click")).name, "削除");

    const screen = await S.readScreen(page, raw);
    const lineFor = (ref: string) => screen.text.split("\n").find((l: string) => l.includes(`[ref=${ref}]`)) ?? "";
    assert.match(lineFor(refs[0]), /^\s*- textbox "領収書番号3" \[ref=.*\] （空。薄い字で「例: R-0000」と表示）$/);
    assert.match(lineFor(refs[1]), /^\s*- textbox "経費の日付" \[ref=.*\] （空。薄い字で「例: 2027-01-05」と表示）$/);
    // 表の見出しは操作の記録で使うだけで、画面の文には足さない（表の形はそのまま見えている）
    assert.match(lineFor(refs[2]), /^\s*- textbox \[ref=.*\] （空）$/);
    assert.match(lineFor(refs[3]), /^\s*- 'textbox "例: 自由記述" \[ref=.*\]' （空。薄い字で「例: 自由記述」と表示）$/);
    assert.match(lineFor(refs[4]), /^\s*- textbox \[ref=.*\] （空）$/);
  });

  test("薄い字に「: 」がある欄（行が引用符で包まれる）: 中身を重ねて足さず、パスワードは伏せる", async () => {
    await open(`<input placeholder="例: 番号" value="R-9"><input type="password" placeholder="例: 暗証" value="abc123">`);
    const out: string = (await S.readScreen(page, await page.ariaSnapshot({ mode: "ai" }))).text;
    assert.equal(out.split("R-9").length, 2, out);
    assert.ok(!out.includes("abc123"), out);
    assert.ok(out.includes("••••••"), out);
  });

  test("aria-modal の窓と後ろの幕: 手前の窓として扱い、幕に覆われたボタンは CLICK_INTERCEPTED", async () => {
    await open(`
      <main><button id="m">メニュー</button><p>本文</p></main>
      <div style="position:fixed;inset:0;background:rgba(0,0,0,.5)"></div>
      <div role="dialog" aria-modal="true" aria-label="確認" style="position:fixed;left:400px;top:200px;width:300px;height:200px;background:#fff">
        <p>本当に消しますか</p><button>はい</button></div>`);
    const raw = await page.ariaSnapshot({ mode: "ai" });
    const { text, layers } = await S.readScreen(page, raw);
    assert.equal(layers.top.kind, "aria");
    assert.match(text.split("\n")[0], /^［画面の手前に「確認」の窓が開いています。後ろの画面は暗くなっていて/);
    assert.equal(await code(S.preflight(loc(refOf(raw, /button "メニュー"/)), "click")), "CLICK_INTERCEPTED");
    assert.equal(await code(S.preflight(loc(refOf(raw, /button "はい"/)), "click")), "OK");
  });

  test("アプリ全体を包む固定の枠は、幕と見なさない", async () => {
    await open(`
      <div style="position:fixed;inset:0;display:flex">
        <nav style="width:200px"><button>受信箱</button></nav>
        <main style="flex:1"><button>作成</button></main>
        <div role="dialog" aria-modal="true" aria-label="小窓" style="position:absolute;right:10px;bottom:10px;width:200px;height:100px">x</div>
      </div>`);
    const raw = await page.ariaSnapshot({ mode: "ai" });
    const { layers } = await S.readScreen(page, raw);
    assert.equal(layers.top, null);
    assert.equal(await code(S.preflight(loc(refOf(raw, /button "作成"/)), "click")), "OK");
  });

  test("使えない状態のボタン: DISABLED（5 秒待たない）", async () => {
    await open(`<button disabled>送信</button>`);
    const raw = await page.ariaSnapshot({ mode: "ai" });
    assert.equal(await code(S.preflight(loc(refOf(raw, /button "送信"/)), "click")), "DISABLED");
  });

  test("出て消えた知らせ: 次に見たときに頭に出る", async () => {
    await open(`<div role="status" id="s"></div><button onclick="s.textContent='保存しました';setTimeout(()=>s.textContent='',300)">保存</button>`);
    await page.getByRole("button", { name: "保存" }).click();
    await page.waitForTimeout(600);
    const { text } = await S.readScreen(page, await page.ariaSnapshot({ mode: "ai" }));
    assert.equal(text.split("\n")[0], "［少し前に画面に出て、今は消えている知らせ:「保存しました」］");
    // 一度伝えたら、次は出さない
    const again = await S.readScreen(page, await page.ariaSnapshot({ mode: "ai" }));
    assert.ok(!again.text.includes("保存しました"));
  });

  test("読み上げ専用（sr-only）の知らせは、人の目に見えないので出さない", async () => {
    const sr = "position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap";
    await open(`<div role="status" id="s" style="${sr}"></div><button onclick="s.textContent='今は 日本語 で表示しています';setTimeout(()=>s.textContent='',300)">切り替え</button>`);
    await page.getByRole("button", { name: "切り替え" }).click();
    await page.waitForTimeout(1400);
    const { text } = await S.readScreen(page, await page.ariaSnapshot({ mode: "ai" }));
    assert.ok(!text.includes("消えている知らせ"), text);
  });

  test("透明から現れる知らせは、見えた後に消えれば出す", async () => {
    await open(`<style>#s{opacity:0;transition:opacity .2s}#s.on{opacity:1}</style><div role="status" id="s"></div>
      <button onclick="s.textContent='送りました';requestAnimationFrame(()=>s.classList.add('on'));setTimeout(()=>{s.classList.remove('on');s.textContent=''},900)">送る</button>`);
    await page.getByRole("button", { name: "送る" }).click();
    await page.waitForTimeout(1500);
    const { text } = await S.readScreen(page, await page.ariaSnapshot({ mode: "ai" }));
    assert.equal(text.split("\n")[0], "［少し前に画面に出て、今は消えている知らせ:「送りました」］");
  });

  test("選択の一覧・チェックボックス・ラジオ・日付の欄", async () => {
    await open(`
      <label for="s">区分</label><select id="s"><option value="">選んでください</option><option value="a">消耗品</option><option value="b">備品</option></select>
      <label><input type="checkbox" id="c"> 至急</label>
      <label><input type="radio" name="r" checked> 郵送</label><label><input type="radio" name="r" id="r2"> 手渡し</label>
      <label>希望日 <input type="date" id="d"></label>`);
    const snap = async () => (await S.readScreen(page, await page.ariaSnapshot({ mode: "ai" }))).text as string;
    const before = await snap();
    assert.match(before, /option "選んでください" \[selected\]/);
    assert.match(before, /option "備品"/);
    assert.ok(before.includes("（空。薄い字で「年/月/日」と表示）"), before);

    const select = loc(refOf(before, /combobox "区分"/));
    assert.equal(await S.fieldType(select), "select");
    await S.preflight(select, "select");
    assert.deepEqual(await S.selectOptions(select, "備品"), ["備品"]);
    await loc(refOf(before, /checkbox "至急"/)).click();
    await loc(refOf(before, /radio "手渡し"/)).click();
    const date = loc(refOf(before, /textbox "希望日"/));
    const text = S.normalizeInput(await S.fieldType(date), "2027/1/5");
    await date.fill(text);
    assert.equal(await S.verifyFill(date, text, "", async () => {}), null);

    const after = await snap();
    assert.match(after, /option "備品" \[selected\]/);
    assert.match(after, /checkbox "至急" \[checked\]/);
    assert.match(after, /radio "手渡し" \[checked\]/);
    assert.match(after, /textbox "希望日".*2027-01-05/);
    assert.equal(await code(S.selectOptions(date, "備品")), "NOT_A_LIST");
  });

  test("キーを押す前の、選ばれている所", async () => {
    await open(`<input aria-label="件名"><button>送る</button>`);
    assert.equal(await S.focusWords(page), "どの欄もボタンも選ばれていない状態で");
    await page.getByRole("textbox", { name: "件名" }).focus();
    assert.equal(await S.focusWords(page), "「件名」の欄で");
  });
});
