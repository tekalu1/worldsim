// Studio の画面を、見えないブラウザーで確かめる試験。資料から作った職場の、作っている途中と Analyze の並び。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { intake } from "../src/intake.ts";
import { serveStudio, type StudioServer } from "../src/studio.ts";
import { fake } from "./days-ai.ts";
import { addIssuesFixture } from "./issues-fixture.ts";
import { makeFixture } from "./studio-fixture.ts";

const TOKEN = "t";
const EXE = [
  process.env.WORLDSIM_CHROME,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((p) => p && fs.existsSync(p));

let root = "", srv: StudioServer, browser: Browser;

/** 3 つの 1 日がある職場を、決まった返事の AI で作る。 */
async function makeWorkplace(dir: string) {
  const folder = path.join(dir, "資料"), base = path.join(dir, ".worldsim", "intake");
  const works = Array.from({ length: 19 }, (_, i) => `届いた用件${i + 1}に返事をする`);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "手順.md"), `${works.join("\n")}\n返事は当日中にする。\n`);
  await intake(folder, { provider: fake({}, works), log: () => {}, base, name: "uketsuke", days: 1 });
}

const progressFile = () => path.join(root, ".worldsim", "intake", "uketsuke", "progress.json");
function markBuilding(running: boolean) {
  const file = progressFile(), p = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  Object.assign(p, { state: running ? "running" : "done", stage: "build", reading: [], pid: running ? process.pid : null, updated: new Date().toISOString() });
  if (running) p.days = { made: 1, total: 3 };
  else delete p.days;
  fs.writeFileSync(file, JSON.stringify(p, null, 2));
}

async function openPage(width = 1280): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ viewport: { width, height: 800 }, locale: "ja-JP" });
  const page = await ctx.newPage();
  return { ctx, page };
}

describe("Studio の画面（ホストの Chrome）", { skip: EXE ? false : "Chrome が見つからない" }, () => {
  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-studio-ui-"));
    const fx = makeFixture(root);
    const issues = addIssuesFixture(fx);
    fs.writeFileSync(path.join(issues, "intake.json"), JSON.stringify({ name: "uketsuke" }));
    await makeWorkplace(root);
    srv = await serveStudio({ port: 0, root, token: TOKEN });
    browser = await chromium.launch({ executablePath: EXE, headless: true });
  });

  after(async () => {
    await browser?.close();
    await srv?.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  test("職場を作っている途中は直せず、行き違いで断られたら保存されている値に戻る。終わると開き直さず直せる", async () => {
    const { ctx, page } = await openPage();
    try {
      await page.goto(srv.url);
      const time = page.locator("#wFix select").first();
      await time.waitFor();
      const before = await time.inputValue();
      await page.locator("#wPlace .lane > .clip").first().click();
      await page.waitForSelector("#drBody select, #drBody input");

      // 画面にはまだ前の状態が見えている直後に、別の所で組み立てが始まったときの行き違いを再現する
      markBuilding(true);
      const values = await time.locator("option").evaluateAll((ns) => ns.map((n) => (n as HTMLOptionElement).value));
      const changed = values.find((v) => v !== before);
      assert.ok(changed, "別の時刻が選べる");
      await time.selectOption(changed);
      await page.waitForFunction((want) => document.querySelector<HTMLSelectElement>("#wFix select")?.value === want, before, { timeout: 5000 });
      const shown = await page.locator("#ctxName").innerText();
      assert.match(shown, /職場を作っている途中/);
      assert.doesNotMatch(shown, /取り込みの途中|\.worldsim|worldsim-studio-ui/);

      await page.waitForFunction(() => document.querySelector<HTMLSelectElement>("#wFix select")?.disabled === true, null, { timeout: 5000 });
      assert.equal(await page.locator("#wFix select").first().isDisabled(), true, "上の時刻の選択");
      assert.equal(await page.locator("#wFix [data-ok]").first().isDisabled(), true, "上の「合っている」");
      assert.equal(await page.locator("#wPlace .lane > .clip").first().isEnabled(), true, "1 日の図は押せる");
      assert.equal(await page.locator("#wPlace .th").first().isEnabled(), true, "人の見出しは押せる");
      assert.equal(await page.locator("#wFix .nm").first().isEnabled(), true, "上の欄の名前は押せる");
      assert.equal(await page.locator("#drBody select, #drBody input").first().isDisabled(), true, "Inspector の欄");
      assert.equal(await page.locator("#drBody [data-ok], #drBody button[type=submit]").first().isDisabled(), true, "Inspector の決める・合っている");

      // 作っている間も、図から Inspector を開いて中身を見られる。開いた欄は直せない
      await page.keyboard.press("Escape");
      await page.locator("#wPlace .lane > .clip").first().click();
      await page.waitForSelector("#drBody select, #drBody input");
      assert.equal(await page.locator("#drBody select, #drBody input").first().isDisabled(), true, "開き直した Inspector の欄も直せない");

      markBuilding(false);
      await page.waitForFunction(() => document.querySelector<HTMLSelectElement>("#wFix select")?.disabled === false, null, { timeout: 5000 });
      assert.equal(await time.isEnabled(), true, "作り終わると開き直さず押せる");
      assert.equal(await page.locator("#drBody select, #drBody input").first().isEnabled(), true, "Inspector も押せる");

      // 言えることの直しにも同じ部品を使っている。作り終わった後は、今までどおり書き換えられる
      await page.keyboard.press("Escape");
      await page.locator('[data-k="t-say"]').click();
      await page.locator('#wSays .y-row:has([aria-label="不明"])').first().click();
      await page.waitForSelector("#drBody form.txt input");
      assert.equal(await page.locator("#drBody form.txt input").isEnabled(), true, "言えることの文は直せる");
      assert.equal(await page.locator("#drBody form.txt button[type=submit]").isEnabled(), true, "言えることの「決める」は押せる");
    } finally {
      markBuilding(false);
      await ctx.close();
    }
  });

  test("幅 1280 の Analyze では、1 日の帯が道の「つまずき」の件数に重ならない", async () => {
    const { ctx, page } = await openPage(1280);
    try {
      await page.goto(`${srv.url}&run=fx-issues&mode=analyze`);
      await page.waitForSelector("#anBody [data-is]");
      await page.waitForSelector("#wFoot .dy");
      const box = await page.evaluate(() => {
        const rect = (sel: string) => {
          const el = document.querySelector(sel) as HTMLElement | null;
          if (!el || el.hidden) return null;
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        return { path: rect("#wHead .path"), foot: rect("#wFoot"), cls: document.getElementById("wFoot")?.className ?? "" };
      });
      assert.ok(box.path && box.foot, `道と帯が出ている: ${JSON.stringify(box)}`);
      const cross = Math.max(0, Math.min(box.path.right, box.foot.right) - Math.max(box.path.left, box.foot.left)) * Math.max(0, Math.min(box.path.bottom, box.foot.bottom) - Math.max(box.path.top, box.foot.top));
      assert.equal(cross, 0, `道と帯が重なっている: ${JSON.stringify(box)}`);
    } finally {
      await ctx.close();
    }
  });
});
