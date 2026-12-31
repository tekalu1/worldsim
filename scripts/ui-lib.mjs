// Studio の画面を Playwright で動かす部品（ui-smoke.mjs が使う）。
// ブラウザーは入っている Chrome / Edge を使う（playwright のブラウザーのダウンロードはしない）。WORLDSIM_CHROME で場所を指定できる。
import fs from "node:fs";
import { chromium } from "playwright-core";

const CANDIDATES = [
  process.env.WORLDSIM_CHROME,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean);

export async function launch() {
  const exe = CANDIDATES.find((p) => fs.existsSync(p));
  return chromium.launch({ executablePath: exe, headless: true, ...(exe ? {} : { channel: "chrome" }) });
}

/** コンソールのエラー・警告、ページの例外、失敗した要求、400 以上の応答を集める（トークンは伏せる）。 */
export function watchErrors(page, expectedAborts = new WeakSet()) {
  const errs = [];
  const mask = (s) => String(s).replace(/token=[^&\s"']+/g, "token=***");
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") errs.push(`console.${m.type()}: ${mask(m.text())}`);
  });
  page.on("pageerror", (e) => errs.push(`pageerror: ${mask(e.message)}`));
  page.on("requestfailed", (r) => {
    if (r.failure()?.errorText === "net::ERR_ABORTED" && expectedAborts.has(r)) return;
    errs.push(`requestfailed: ${mask(r.url())} ${r.failure()?.errorText ?? ""}`);
  });
  page.on("response", (r) => {
    if (r.status() >= 400) errs.push(`http ${r.status()}: ${mask(r.url())}`);
  });
  return errs;
}

export async function newPage(browser, url, { theme = "dark", run, mode, width = 1600, height = 900, before } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(url).origin }).catch(() => {});
  const page = await ctx.newPage();
  const expectedAborts = new WeakSet();
  const errs = watchErrors(page, expectedAborts);
  const u = new URL(url);
  u.searchParams.set("theme", theme);
  if (run) u.searchParams.set("run", run);
  if (mode) u.searchParams.set("mode", mode);
  await before?.(page);
  await page.goto(u.toString());
  return { ctx, page, errs, expectedAborts };
}

/** 画像が読み込めた（naturalWidth > 0）まで待つ。 */
export async function imgLoaded(page, selector, timeout = 8000) {
  await page.waitForFunction(
    (sel) => {
      const el = document.querySelector(sel);
      return !!el && el.complete && el.naturalWidth > 0;
    },
    selector,
    { timeout },
  );
}
