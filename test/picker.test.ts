// ファイルを選ぶ窓（workstation/picker.mjs）と、その手の記録の試験。窓はホストの Chrome で開く。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";
import { ActionSchema, parseDecision, type Action } from "../src/core/actions.ts";
import { describeAction } from "../src/core/actor.ts";
import { actionMemo } from "../src/core/memory.ts";
import { Pacer, surfaceOf } from "../src/core/pace.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const P = (await import(pathToFileURL(path.resolve(import.meta.dirname, "..", "..", "workstation", "picker.mjs")).href)) as any;

const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-picker-")));
const home = path.join(top, "home");
const shared = path.join(top, "shared");
const places = { home, shared };
const put = (p: string, text = "x") => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};
put(path.join(home, "メモ.txt"), "覚え書き");
put(path.join(home, "書類", "控え.txt"));
put(path.join(home, ".chromium-profile", "Cookies"), "secret");
put(path.join(shared, "資料", "名簿.csv"), "名前,役");
put(path.join(shared, "資料", "中", "規程.md"), "# 規程");
put(path.join(shared, "..案.txt"));
put(path.join(top, "etc", "passwd"), "secret");
fs.mkdirSync(path.join(shared, "空"));
// Windows でも権限なしで作れるリンク（junction）
fs.symlinkSync(path.join(top, "etc"), path.join(shared, "抜け道"), "junction");
fs.mkdirSync(path.join(shared, "リンク入り"));
fs.symlinkSync(path.join(home, ".chromium-profile"), path.join(shared, "リンク入り", "設定"), "junction");
after(() => fs.rmSync(top, { recursive: true, force: true }));

const codeOf = (f: () => unknown) => {
  try {
    f();
    return "OK";
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};
const codeOfAsync = (p: Promise<unknown>) => p.then(() => "OK", (e: { code?: string }) => e.code ?? String(e));

const MANY = { folder: false, multiple: true };
const ONE = { folder: false, multiple: false };
const FOLDER = { folder: true, multiple: true };

test("pickPaths: 選べるのは、自分のホームと共有フォルダーの中だけ", () => {
  const code = (w: string | string[], kind = MANY) => codeOf(() => P.pickPaths(w, kind, places));
  assert.equal(code("~/メモ.txt"), "OK");
  assert.equal(code("メモ.txt"), "OK");
  assert.equal(code(path.join(shared, "資料", "名簿.csv")), "OK");
  assert.equal(code(path.join(shared, "..案.txt")), "OK");
  // 端末の仕組みのファイル
  assert.equal(code(path.join(top, "etc", "passwd")), "PICK_OUT_OF_REACH");
  assert.equal(code(path.join(top, "etc", "無い")), "PICK_OUT_OF_REACH", "見えない場所は、有るか無いかも言わない");
  assert.equal(code("~/../etc/passwd"), "PICK_OUT_OF_REACH");
  assert.equal(code("/proc/1/environ"), "PICK_OUT_OF_REACH");
  assert.equal(code("~/.chromium-profile/Cookies"), "PICK_OUT_OF_REACH");
  assert.equal(code(path.join(shared, "抜け道", "passwd")), "PICK_OUT_OF_REACH", "リンクは指す先で見る");
  assert.equal(code("~", FOLDER), "PICK_OUT_OF_REACH");
  assert.equal(code("~/.chromium-profile", FOLDER), "PICK_OUT_OF_REACH");
  assert.equal(code(path.join(shared, "リンク入り"), FOLDER), "PICK_OUT_OF_REACH");
  assert.equal(code("~/無い.txt"), "PICK_NOT_FOUND");
});

test("pickPaths: 窓の種類に合わない物は、理由をつけて断る", () => {
  const [a, b] = ["~/メモ.txt", path.join(shared, "資料", "名簿.csv")];
  assert.equal(P.pickPaths([a, b, a], MANY, places).length, 2, "同じ物は 1 つに数える");
  assert.equal(codeOf(() => P.pickPaths([a, b], ONE, places)), "PICK_ONLY_ONE");
  assert.equal(codeOf(() => P.pickPaths(["~/書類", path.join(shared, "資料")], FOLDER, places)), "PICK_ONLY_ONE");
  assert.equal(codeOf(() => P.pickPaths("~/書類", MANY, places)), "PICK_WRONG_KIND");
  assert.equal(codeOf(() => P.pickPaths(a, FOLDER, places)), "PICK_WRONG_KIND");
  assert.deepEqual(P.pickPaths(path.join(shared, "資料"), FOLDER, places), [{ path: path.join(shared, "資料"), files: 2 }]);
});

test("手の形・時間・控えに、選んだ物が残る", () => {
  const pick = (paths: string | string[]): Action => ({ type: "pick_files", paths });
  assert.ok(parseDecision('{"thought":"","action":{"type":"pick_files","paths":["/mnt/shared/a.csv"]}}').ok);
  assert.ok(!ActionSchema.safeParse({ type: "pick_files", paths: [] }).success);
  assert.equal(surfaceOf(pick("a")), "browser");
  assert.equal(surfaceOf({ type: "cancel_pick" }), "browser");
  assert.equal(describeAction(pick(["/mnt/shared/a.csv", "~/b.csv"])), "pick_files /mnt/shared/a.csv、~/b.csv");
  assert.match(describeAction(pick(["1", "2", "3", "4", "5", "6", "7"])), /5 ほか 2 件$/);
  assert.equal(actionMemo(pick(["/mnt/shared/a.csv", "~/b.csv"]), "", "", ""), "選んだファイル a.csv、b.csv");

  const pacer = new Pacer({ browser: "mid", files: "mid", mail: "mid" });
  const ms = (a: Action) => pacer.act(a, { source: "", screen: "" }).operate;
  assert.ok(ms(pick(["a", "b", "c"])) > ms(pick("a")), "選ぶ数だけ手間がかかる");
  assert.ok(ms(pick("a")) > ms({ type: "cancel_pick" }) && ms({ type: "cancel_pick" }) > 0);
});

const EXE = [
  process.env.WORLDSIM_UI_CHROME,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((p) => p && fs.existsSync(p));

describe("ブラウザーの窓（ホストの Chrome）", { skip: EXE ? false : "Chrome が見つからない" }, () => {
  let browser: Browser;
  let page: Page;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let picker: any;
  before(async () => {
    browser = await chromium.launch({ executablePath: EXE, headless: true });
  });
  after(async () => {
    await browser?.close();
  });
  const press = async () => {
    await page.click("#b");
    await page.waitForTimeout(300);
  };
  const open = async (attrs: string, attached = true) => {
    await page?.close();
    page = await browser.newPage();
    picker = P.createPicker(places);
    picker.watch(page);
    await page.setContent(`<button id="b">取り込む</button><ul id="log"></ul><script>
      const f = Object.assign(document.createElement("div"), { innerHTML: '<input type="file" ${attrs} hidden>' }).firstChild;
      if (${attached}) document.body.append(f);
      const log = (t) => document.getElementById("log").append(Object.assign(document.createElement("li"), { textContent: t }));
      f.addEventListener("change", async () => { for (const x of f.files) log((x.webkitRelativePath || x.name) + "=" + (await x.text())); });
      f.addEventListener("cancel", () => log("取り消し"));
      document.getElementById("b").onclick = () => f.click();
    </script>`);
    await press();
  };
  const log = async () => {
    await page.waitForTimeout(200);
    return (await page.locator("#log li").allTextContents()).sort();
  };

  test("いくつでも選べる窓: 開いたと伝え、選ぶまで後ろの画面を断り、選ぶと中身がアプリに届く", async () => {
    await open("multiple");
    assert.equal(await picker.opened(), "ファイルを選ぶ窓（いくつでも選べる）が開きました。");
    assert.match(await picker.line(), /^［ファイルを選ぶ窓（いくつでも選べる）が手前に開いています。/);
    assert.equal(await codeOfAsync(picker.refuseBehind()), "PICKER_OPEN");
    // 選べない物なら、窓は開いたまま
    assert.equal(await codeOfAsync(picker.pick(["~/無い.txt"])), "PICK_NOT_FOUND");
    assert.equal(await picker.isOpen(), true);
    assert.equal(await picker.pick(["~/メモ.txt", path.join(shared, "資料", "名簿.csv")]), "ファイル「メモ.txt」「名簿.csv」を選びました。");
    assert.deepEqual(await log(), ["メモ.txt=覚え書き", "名簿.csv=名前,役"].sort());
    assert.equal(await picker.line(), "");
    assert.equal(await codeOfAsync(picker.refuseBehind()), "OK");
    assert.equal(await codeOfAsync(picker.pick("~/メモ.txt")), "NO_PICKER");
  });

  test("1 つだけの窓: 2 つは断る。画面に置いていない欄でも選べる", async () => {
    await open("", false);
    assert.equal(await picker.opened(), "ファイルを 1 つ選ぶ窓が開きました。");
    assert.equal(await codeOfAsync(picker.pick(["~/メモ.txt", "~/書類/控え.txt"])), "PICK_ONLY_ONE");
    await picker.pick("~/メモ.txt");
    assert.deepEqual(await log(), ["メモ.txt=覚え書き"]);
  });

  test("フォルダーの窓: 中のファイルが、フォルダーの名前つきで届く", async () => {
    await open("webkitdirectory");
    assert.equal(await picker.opened(), "フォルダーを選ぶ窓が開きました。");
    assert.equal(await picker.pick(path.join(shared, "資料")), "フォルダー「資料」を選びました（中のファイル 2 個）。");
    assert.deepEqual(await log(), ["資料/中/規程.md=# 規程", "資料/名簿.csv=名前,役"].sort());
  });

  test("取り消すとアプリに伝わり、もう一度開ける", async () => {
    await open("");
    assert.equal(await picker.cancel(), "ファイルを選ぶ窓を、何も選ばずに閉じました。");
    assert.deepEqual(await log(), ["取り消し"]);
    assert.equal(await codeOfAsync(picker.cancel()), "NO_PICKER");
    await press();
    assert.equal(await picker.isOpen(), true);
  });

  test("ページを移ると、窓も閉じる", async () => {
    await open("");
    await page.goto("about:blank");
    assert.equal(await picker.isOpen(), false);
    assert.equal(await picker.line(), "");
  });
});
