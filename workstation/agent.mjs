// WorldSim Workstation Agent
// コンテナの中で動く小さな RPC サーバー。ホストは `docker exec -i <container> node /opt/ws/agent.mjs` で起動し、
// 標準入力に 1 行 1 JSON のリクエスト {id, op, args}、標準出力に 1 行 1 JSON の応答 {id, ok, result|error, events} を流す。
// ポートは一切開けない。ログは標準エラー。
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { createPicker } from "./picker.mjs";
import { buildRefTable, pickRecovered } from "./refs.mjs";
import { fieldTargetWords, fieldType, fillField, focusWords, liveRegionWatcher, normalizeInput, preflight, readScreen, screenMarks, selectOptions, splitBoxes, trimSnapshot } from "./screen.mjs";

const HOME = process.env.HOME || os.homedir();
const MAILPIT = process.env.WS_MAILPIT_URL || "http://mailpit:8025";
const TARGET_HOSTS = (process.env.WS_TARGET_HOSTS || "").split(",").map((s) => s.trim()).filter(Boolean);
const PROFILE_DIR = path.join(HOME, ".chromium-profile");
// 世界の中は http だけ。本番では https で使うアプリの画面なので、対象のアプリだけ安全な接続として扱う
// （そうしないと crypto.randomUUID・クリップボード・Service Worker などが使えず、本物では起きない失敗になる）
const TARGET_ORIGINS = (process.env.WS_TARGET_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
// 軽い版（headless shell）はこの指定を無視するので、人が使うのと同じ通常版の Chromium で開く
const CHROMIUM = {
  channel: "chromium",
  headless: true,
  args: [
    "--no-sandbox",
    "--disable-dev-shm-usage",
    ...(TARGET_ORIGINS.length ? ["--unsafely-treat-insecure-origin-as-secure=" + TARGET_ORIGINS.join(",")] : []),
  ],
};

const events = [];
const pushEvent = (e) => events.push({ ts: new Date().toISOString(), ...e });

// ---------- Browser ----------
let ctx = null;
let worldTime;
function writeTime(ms) {
  const data = Buffer.alloc(8);
  data.writeBigInt64LE(BigInt(ms));
  // 同じ領域を上書きする。切り詰めると他のプロセスの mmap が壊れる。
  fs.writeFileSync("/run/world-clock/ms", data, { flag: "r+" });
}
let page = null;
const picker = createPicker({ home: HOME, shared: "/mnt/shared" });

async function ensureBrowser() {
  if (ctx && page && !page.isClosed()) return;
  if (!ctx) {
    // Checkpoint から戻した home には、前のコンテナの「使用中」の印が残る（別のホスト名の印は Chromium が起動を拒む）。この端末のブラウザーは 1 つだけなので消してよい
    for (const f of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
      try { fs.rmSync(path.join(PROFILE_DIR, f), { force: true }); } catch {}
    }
    const { chromium } = await import("playwright-core");
    ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
      ...CHROMIUM,
      viewport: { width: 1280, height: 800 },
      locale: "ja-JP",
      timezoneId: "Asia/Tokyo",
    });
    if (worldTime !== undefined) await ctx.clock.setFixedTime(worldTime);
    ctx.on("response", (r) => {
      const status = r.status();
      if (/^(POST|PATCH|PUT)$/.test(r.request().method()) && status >= 200 && status < 400)
        pushEvent({ type: "write_response", status, url: r.url() });
      if (status >= 400) pushEvent({ type: "http_error", status, method: r.request().method(), url: r.url() });
    });
    ctx.on("requestfailed", (r) => {
      const f = r.failure()?.errorText ?? "";
      if (/ERR_ABORTED/.test(f)) return;
      pushEvent({ type: "request_failed", method: r.method(), url: r.url(), error: f });
    });
    ctx.on("console", (m) => {
      if (m.type() === "error") pushEvent({ type: "js_console_error", text: m.text().slice(0, 500), url: m.location()?.url ?? "" });
    });
    ctx.on("weberror", (e) => pushEvent({ type: "js_page_error", text: String(e.error()?.message ?? e.error()).slice(0, 500) }));
    // 数秒で消える知らせを覚えておく（次に見たとき「出て消えた」と伝える）
    await ctx.addInitScript(liveRegionWatcher).catch(() => {});
    ctx.on("page", (p) => hookPage(p));
    for (const p of ctx.pages()) hookPage(p);
  }
  const pages = ctx.pages();
  page = pages.length ? pages[pages.length - 1] : await ctx.newPage();
}

function hookPage(p) {
  page = p;
  picker.watch(p);
  p.on("dialog", async (d) => {
    pushEvent({ type: "js_dialog", kind: d.type(), text: d.message().slice(0, 300) });
    await d.accept().catch(() => {});
  });
  p.on("framenavigated", (f) => {
    if (f !== p.mainFrame()) return;
    const u = f.url();
    if (!/^https?:/.test(u)) return;
    const host = new URL(u).hostname;
    if (TARGET_HOSTS.length && !TARGET_HOSTS.includes(host)) pushEvent({ type: "outside_target", url: u });
  });
  p.on("close", () => {
    if (page === p && ctx) {
      const rest = ctx.pages();
      page = rest.length ? rest[rest.length - 1] : null;
    }
  });
}

async function settle() {
  await page.waitForLoadState("domcontentloaded", { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(500);
}

// 人が最後に見た画面の目印（sys.watch_screen で頼まれた世界だけ控える）
let watching = false;
let seenMarks = null;

async function observePage(withShot) {
  await ensureBrowser();
  if (watching) seenMarks = await page.evaluate(screenMarks).catch(() => null);
  const measured = await page.ariaSnapshot({ mode: "ai", boxes: true }).catch((e) => `(スナップショットを取れません: ${String(e.message).slice(0, 120)})`);
  const { text: snap, boxes } = splitBoxes(measured);
  refTable = buildRefTable(snap);
  // 手前の窓・inert・空の欄の薄い字・消えた知らせを、人の見え方に合わせて組み直す（screen.mjs）
  const screen = await readScreen(page, snap).catch(() => ({ text: snap, layers: null }));
  // 手前の窓が出た・消えたときだけ facts に残す（毎回は残さない）
  const front = screen.layers?.top ? `${screen.layers.top.kind}:${screen.layers.top.name}` : null;
  if (front !== lastFront) {
    if (front) pushEvent({ type: "front_window", name: screen.layers.top.name, kind: screen.layers.top.kind, found_line: screen.layers.top.line !== null });
    else if (lastFront) pushEvent({ type: "front_window_gone", was: lastFront.replace(/^[a-z]+:/, "") });
    lastFront = front;
  }
  const omitted = [];
  const res = { omitted, url: page.url(), title: await page.title().catch(() => ""), snapshot: trimSnapshot(screen.text, { omitted, boxes, viewport: screen.viewport, popups: screen.popups }) };
  // ファイルを選ぶ窓は OS が出すので、画面の一覧にも写真にも写らない
  const pickerLine = await picker.line();
  if (pickerLine) {
    res.snapshot = [pickerLine, res.snapshot].join("\n");
    for (const o of omitted) { o.start++; o.end++; }
  }
  if (withShot) {
    const buf = await page.screenshot({ type: "jpeg", quality: 60 }).catch(() => null);
    if (buf) res.screenshot_b64 = buf.toString("base64");
  }
  return res;
}

function normalizeKey(k) {
  return String(k)
    .split("+")
    .map((p) => {
      const t = p.trim();
      const map = { ctrl: "Control", control: "Control", cmd: "Meta", command: "Meta", meta: "Meta", return: "Enter", esc: "Escape", del: "Delete" };
      return map[t.toLowerCase()] ?? (t.length === 1 ? t : t[0].toUpperCase() + t.slice(1));
    })
    .join("+");
}

// 直前の snapshot の ref → {role, name, nth}（refs.mjs）。ref が作り直されて解決しなくなったら、これで探し直す。
let refTable = new Map();
let lastFront = null;

async function resolveRef(ref, opts = {}) {
  // e12（ページ）と f1e12（ページの中の iframe。Playwright が枠ごとに頭を付ける）の 2 つの形
  if (!/^(f\d+)?e\d+$/.test(String(ref))) throw Object.assign(new Error(`ref の形が正しくありません: ${ref}`), { code: "BAD_REF" });
  const direct = page.locator(`aria-ref=${ref}`);
  if (opts.noRecover || (await direct.count().catch(() => 0)) > 0) return direct;
  const m = refTable.get(String(ref));
  if (m?.name) {
    try {
      const loc = page.getByRole(m.role, { name: m.name, exact: true });
      const n = await loc.count();
      const nth = pickRecovered(m, n);
      if (nth !== null) {
        pushEvent({ type: "ref_recovered", ref, role: m.role, name: m.name.slice(0, 80), matches: n, nth });
        return loc.nth(nth);
      }
    } catch {}
  }
  pushEvent({ type: "ref_gone", ref, role: m?.role ?? null, name: m?.name ? m.name.slice(0, 80) : null });
  throw Object.assign(new Error("その要素は今の画面にありません（画面が作り直された可能性があります）。look で画面を見直してください"), { code: "ELEMENT_GONE" });
}

async function browserOp(op, a) {
  await ensureBrowser();
  const shot = a.screenshot !== false;
  if (op === "browser.pick_files" || op === "browser.cancel_pick" || (op === "browser.press" && normalizeKey(a.key) === "Escape" && (await picker.isOpen()))) {
    let note;
    try {
      note = op === "browser.pick_files" ? await picker.pick(a.paths) : await picker.cancel();
    } catch (e) {
      throw classify(e);
    }
    await settle();
    return { ...(await observePage(shot)), action_note: note + (await picker.opened()) };
  }
  if (op !== "browser.snapshot") await picker.refuseBehind();
  if (op === "browser.goto") {
    let resp = null;
    let navError;
    try {
      resp = await page.goto(a.url, { waitUntil: "domcontentloaded", timeout: 15000 });
    } catch (e) {
      navError = String(e.message).split("\n")[0].slice(0, 200);
      pushEvent({ type: "nav_failed", url: a.url, error: navError });
    }
    await settle();
    return { ...(await observePage(shot)), status: resp?.status() ?? null, nav_error: navError };
  }
  if (op === "browser.click") {
    let target = null;
    try {
      // trial / no_recover は計測用（trial=押さずに「押せる状態か」だけ確かめる。no_recover=ref の探し直しをしない）
      const loc = await resolveRef(a.ref, { noRecover: a.no_recover });
      // 手前の窓の後ろ・inert・使えない状態・別の要素に覆われている、は押す前に理由付きで断る（screen.mjs）
      target = await preflight(loc, "click");
      await loc.click({ timeout: 5000, trial: Boolean(a.trial) });
    } catch (e) {
      throw classify(e);
    }
    await settle();
    const pressed = target?.name ? `「${target.name}」` : fieldTargetWords(target);
    return { ...(await observePage(shot)), action_note: (pressed ? `${pressed}を押しました。` : "押しました。") + (await picker.opened()) };
  }
  if (op === "browser.fill" || op === "browser.select") {
    let note = null;
    let target = null;
    let chosen = null;
    let field;
    try {
      const loc = await resolveRef(a.ref, { noRecover: a.no_recover });
      const type = await fieldType(loc);
      // 選択の一覧に文字を打つと、人はその項目が選ばれる。fill で来ても同じに扱う
      const picking = op === "browser.select" || type === "select";
      target = await preflight(loc, picking ? "select" : "fill");
      field = await loc.evaluate((el) => el.type === "password" ? null : ({
        name: el.labels?.[0]?.innerText || el.getAttribute("aria-label") || el.name,
        before: el.selectedOptions ? [...el.selectedOptions].map(o => o.text).join(", ") : el.value,
        type: el.type,
      }));
      if (picking) {
        chosen = await selectOptions(loc, op === "browser.select" ? a.option : String(a.text ?? ""));
        await settle();
      } else {
        const text = normalizeInput(type, a.text);
        note = await fillField(loc, text, target?.value, settle);
      }
    } catch (e) {
      throw classify(e);
    }
    const words = fieldTargetWords(target, { list: Boolean(chosen) });
    const head = chosen ? `${words ? `${words}で` : ""}「${chosen.join("」「")}」を選びました。` : words ? `${words}に入れました。` : "欄に入れました。";
    return { ...(await observePage(shot)), field: field && { ...field, after: chosen?.join(", ") ?? a.text }, action_note: note ? `${head}${note}` : head };
  }
  if (op === "browser.press") {
    const key = normalizeKey(a.key);
    let where = "";
    try {
      where = await focusWords(page);
      await page.keyboard.press(key);
    } catch (e) {
      throw classify(e);
    }
    await settle();
    return { ...(await observePage(shot)), action_note: `${where}${where ? " " : ""}${key} を押しました。${await picker.opened()}` };
  }
  if (op === "browser.snapshot") return await observePage(shot);
  throw Object.assign(new Error(`unknown op ${op}`), { code: "UNKNOWN_OP" });
}

function classify(e) {
  const full = String(e.message ?? e);
  const msg = full.split("\n")[0].slice(0, 300);
  // Playwright の call log（「何に遮られたか」「何回リトライしたか」）は診断に要るので detail に残す
  const detail = full.slice(0, 2000);
  if (["BAD_REF", "ELEMENT_GONE", "INERT", "DISABLED", "READONLY", "CLICK_INTERCEPTED", "VALUE_NOT_SET", "NOT_A_LIST", "NO_SUCH_OPTION"].includes(e.code) || /^(?:NO_PICKER|PICK(?:ER)?_[A-Z_]+)$/.test(e.code)) return e;
  // 手前に別の要素（ダイアログなど）が重なって押せない = アプリの画面の事実。Actor には見たままを返し、原因の要素は detail にだけ残す
  if (/intercepts pointer events/.test(full)) return Object.assign(new Error("押せませんでした（手前に別の要素が重なっています）"), { code: "CLICK_INTERCEPTED", detail });
  if (/Timeout/.test(msg)) return Object.assign(new Error(`要素を操作できませんでした（見つからない/隠れている/時間切れ）: ${msg}`), { code: "ELEMENT_TIMEOUT", detail });
  return Object.assign(new Error(msg), { code: e.code ?? "BROWSER_ERROR", detail });
}

// ---------- Files ----------
function resolvePath(p) {
  const s = String(p ?? ".");
  if (s === "~") return HOME;
  if (s.startsWith("~/")) return path.join(HOME, s.slice(2));
  return path.isAbsolute(s) ? s : path.join(HOME, s);
}

function fsErr(e) {
  return Object.assign(new Error(`${e.code ?? "ERR"}: ${e.message}`), { code: e.code ?? "FS_ERROR" });
}

async function fileOp(op, a) {
  try {
    if (op === "fs.ls") {
      const dir = resolvePath(a.path);
      const names = fs.readdirSync(dir, { withFileTypes: true });
      return {
        path: dir,
        entries: names.map((d) => {
          let size = 0, mtime = null;
          try { const st = fs.statSync(path.join(dir, d.name)); size = st.size; mtime = st.mtime.toISOString(); } catch {}
          return { name: d.name, type: d.isDirectory() ? "dir" : "file", size, mtime };
        }),
      };
    }
    if (op === "fs.read") {
      const p = resolvePath(a.path);
      const buf = fs.readFileSync(p);
      if (buf.includes(0)) return { path: p, binary: true, size: buf.length };
      const max = a.max ?? 8000;
      const text = buf.toString("utf8");
      return { path: p, size: buf.length, text: text.slice(0, max), truncated: text.length > max };
    }
    if (op === "fs.write") {
      const p = resolvePath(a.path);
      const existed = fs.existsSync(p);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      if (a.append) fs.appendFileSync(p, String(a.content ?? ""));
      else fs.writeFileSync(p, String(a.content ?? ""));
      return { path: p, bytes: fs.statSync(p).size, created: !existed };
    }
    if (op === "fs.copy") {
      const s = resolvePath(a.src), d = resolvePath(a.dst);
      const existed = fs.existsSync(d);
      fs.mkdirSync(path.dirname(d), { recursive: true });
      fs.cpSync(s, d, { recursive: true });
      return { src: s, dst: d, created: !existed };
    }
    if (op === "fs.move") {
      const s = resolvePath(a.src), d = resolvePath(a.dst);
      fs.mkdirSync(path.dirname(d), { recursive: true });
      try { fs.renameSync(s, d); } catch (e) {
        if (e.code !== "EXDEV") throw e;
        fs.cpSync(s, d, { recursive: true });
        fs.rmSync(s, { recursive: true, force: true });
      }
      return { src: s, dst: d };
    }
  } catch (e) {
    throw fsErr(e);
  }
  throw Object.assign(new Error(`unknown op ${op}`), { code: "UNKNOWN_OP" });
}

// ---------- Mail ----------
async function mp(p) {
  const r = await fetch(MAILPIT + p);
  const text = await r.text();
  if (!r.ok) throw Object.assign(new Error(`Mailpit ${r.status}: ${text.slice(0, 200)}`), { code: "MAIL_ERROR" });
  return text ? JSON.parse(text) : {};
}

const addr = (x) => x?.Address ?? "";
const summarize = (m) => ({
  id: m.ID,
  from: addr(m.From),
  from_name: m.From?.Name ?? "",
  to: (m.To ?? []).map(addr),
  cc: (m.Cc ?? []).map(addr),
  subject: m.Subject,
  created: m.Created,
  snippet: (m.Snippet ?? "").slice(0, 120),
  attachments: m.Attachments ?? 0,
});

async function mailOp(op, a) {
  if (op === "mail.list" || op === "sys.mail_query") {
    const q = [];
    if (a.to) q.push(`to:${a.to}`);
    if (a.from) q.push(`from:${a.from}`);
    if (a.subject) q.push(`subject:"${a.subject}"`);
    // 条件が無いときは全件の一覧（search の "*" は今の Mailpit では 1 件も返さない）
    const res = q.length
      ? await mp(`/api/v1/search?query=${encodeURIComponent(q.join(" "))}&limit=${a.limit ?? 50}`)
      : await mp(`/api/v1/messages?limit=${a.limit ?? 50}`);
    return { total: res.messages_count ?? res.total ?? (res.messages ?? []).length, messages: (res.messages ?? []).map(summarize) };
  }
  if (op === "mail.read") {
    const m = await mp(`/api/v1/message/${encodeURIComponent(a.id)}`);
    return {
      id: m.ID,
      from: addr(m.From),
      to: (m.To ?? []).map(addr),
      cc: (m.Cc ?? []).map(addr),
      subject: m.Subject,
      created: m.Date,
      truncated: String(m.Text ?? "").length > (a.max ?? 6000),
      text: String(m.Text ?? "").slice(0, a.max ?? 6000),
      attachments: (m.Attachments ?? []).map((x) => x.FileName),
    };
  }
  if (op === "mail.send" || op === "sys.mail_inject") {
    // 送信 API は Date の指定を拒むので、日時を付けたメールを SMTP で届ける。
    const { default: mail } = await import("nodemailer");
    const transport = mail.createTransport({ host: new URL(MAILPIT).hostname, port: 1025, ignoreTLS: true });
    const sent = await transport.sendMail({
      from: { address: a.from, name: a.from_name ?? "" }, to: a.to, cc: a.cc,
      subject: a.subject, text: a.body, date: worldTime === undefined ? new Date() : new Date(worldTime),
    });
    // Mailpit は受理したメールの ID を応答の末尾に返す。
    return { id: sent.response.trim().split(/\s+/).at(-1), to: [].concat(a.to ?? []) };
  }
  throw Object.assign(new Error(`unknown op ${op}`), { code: "UNKNOWN_OP" });
}

// ---------- Desktop GUI（desktop 型の Workstation だけ。Xvfb + openbox + LibreOffice + AT-SPI） ----------
const DESKTOP_DIR = "/tmp/worldsim-desktop";
const GUI_REFS = "/tmp/worldsim-gui-refs.json";
const LO_PROFILE = path.join(HOME, ".lo-profile");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function guiEnv() {
  // LANG は C.UTF-8（日本語名のファイルを LibreOffice が開ける・画面の文言が英語で安定する）
  const env = { ...process.env, DISPLAY: process.env.DISPLAY || ":99", SAL_USE_VCLPLUGIN: "gtk3", GNOME_ACCESSIBILITY: "1", XDG_RUNTIME_DIR: "/tmp/runtime-pwuser", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" };
  try { env.DBUS_SESSION_BUS_ADDRESS = fs.readFileSync(`${DESKTOP_DIR}/dbus-address`, "utf8").trim(); } catch {}
  return env;
}

function guiErr(code, message, detail) {
  return Object.assign(new Error(message), { code, detail });
}

function sh(cmd, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { env: guiEnv(), timeout, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: stdout ?? "", stderr: stderr ?? "", timedOut: Boolean(err && err.killed) });
    });
  });
}

function ensureDesktop() {
  if (!fs.existsSync(`${DESKTOP_DIR}/ready`)) throw guiErr("NO_DESKTOP", "この端末にはデスクトップのアプリがありません");
}

async function guiWindows() {
  const r = await sh("wmctrl", ["-l"]);
  return r.stdout
    .split("\n")
    .map((l) => /^(0x[0-9a-f]+)\s+(-?\d+)\s+\S+\s+(.*)$/i.exec(l))
    .filter(Boolean)
    .map((m) => ({ id: m[1], title: m[3].trim() }));
}

async function guiShot() {
  const file = `${DESKTOP_DIR}/shot.jpg`;
  try { fs.rmSync(file, { force: true }); } catch {}
  const r = await sh("scrot", ["-o", "-q", "55", file]);
  if (r.code !== 0 || !fs.existsSync(file)) return null;
  return fs.readFileSync(file).toString("base64");
}

/** LibreOffice の設定（ロックファイルを作らない・起動時の案内を出さない）を、初回だけ置く。 */
function ensureLoProfile() {
  const dir = path.join(LO_PROFILE, "user");
  const xcu = path.join(dir, "registrymodifications.xcu");
  if (fs.existsSync(xcu)) return;
  fs.mkdirSync(dir, { recursive: true });
  const item = (p, name, v) => `<item oor:path="${p}"><prop oor:name="${name}" oor:op="fuse"><value>${v}</value></prop></item>`;
  fs.writeFileSync(
    xcu,
    `<?xml version="1.0" encoding="UTF-8"?>\n<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n` +
      [
        item("/org.openoffice.Office.Common/Misc", "UseLocking", "false"), // .~lock.<名前># を作らない
        item("/org.openoffice.Office.Common/Misc", "UseLockFile", "false"),
        item("/org.openoffice.Office.Common/Misc", "FirstRun", "false"),
        item("/org.openoffice.Office.Common/Misc", "ShowTipOfTheDay", "false"),
        item("/org.openoffice.Office.Common/Misc", "CrashReport", "false"),
        item("/org.openoffice.Office.Common/Misc", "EnableATToolSupport", "true"),
        item("/org.openoffice.Office.Recovery/AutoSave", "Enabled", "false"),
        item("/org.openoffice.Office.Recovery/RecoveryInfo", "Crashed", "false"),
      ].join("\n") +
      `\n</oor:items>\n`,
  );
}

const LO_FLAGS = { calc: "--calc", writer: "--writer", libreoffice: "--calc", spreadsheet: "--calc" };

async function guiOpen(a) {
  ensureDesktop();
  ensureLoProfile();
  const target = String(a.target ?? "").trim();
  const before = new Set((await guiWindows()).map((w) => w.id));
  const args = [`-env:UserInstallation=file://${LO_PROFILE}`, "--norestore", "--nologo"];
  let label = target;
  const app = LO_FLAGS[target.toLowerCase()];
  if (app) args.push(app);
  else {
    const p = resolvePath(target);
    if (!fs.existsSync(p)) throw guiErr("FILE_NOT_FOUND", `ファイルが見つかりません: ${p}`);
    args.push(p);
    label = path.basename(p);
  }
  const child = spawn("soffice", args, { env: guiEnv(), detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
  const t0 = Date.now();
  let fresh = null;
  while (Date.now() - t0 < 70000) {
    await sleep(700);
    const now = await guiWindows();
    fresh = now.find((w) => !before.has(w.id) && /LibreOffice|\.(ods|xlsx|xls|odt|docx)/i.test(w.title));
    if (fresh) break;
  }
  if (!fresh) throw guiErr("OPEN_TIMEOUT", `「${label}」の窓が開きませんでした（時間切れ）`);
  await sleep(2500); // 窓の中身が描かれるのを少し待つ
  return { windows: await guiWindows(), opened: fresh.title, screenshot_b64: await guiShot() };
}

const XDO_KEYS = {
  ctrl: "ctrl", control: "ctrl", alt: "alt", shift: "shift", cmd: "super", meta: "super", enter: "Return", return: "Return", esc: "Escape", escape: "Escape",
  del: "Delete", delete: "Delete", backspace: "BackSpace", tab: "Tab", space: "space", arrowdown: "Down", arrowup: "Up", arrowleft: "Left", arrowright: "Right",
  pagedown: "Next", pageup: "Prior", home: "Home", end: "End",
};
const xdoKey = (k) =>
  String(k)
    .split("+")
    .map((p) => XDO_KEYS[p.trim().toLowerCase()] ?? p.trim())
    .join("+");

/** キー入力を受ける窓が無ければ、いちばん新しい窓を前に出す。キーを受ける窓の題名を返す（人には、どの窓が前にあるか見えている）。 */
async function guiFocus() {
  const act = await sh("xdotool", ["getactivewindow"]);
  if (!(act.code === 0 && act.stdout.trim())) {
    const ws = await guiWindows();
    if (ws.length) await sh("wmctrl", ["-i", "-a", ws[ws.length - 1].id]);
  }
  const nm = await sh("xdotool", ["getactivewindow", "getwindowname"]);
  return nm.code === 0 ? nm.stdout.trim() : "";
}

/** その座標のいちばん手前の窓の題名（押した所に別の窓が重なっていないかを見るため）。 */
async function guiWindowAt() {
  const r = await sh("xdotool", ["getmouselocation", "--shell"]);
  const id = /WINDOW=(\d+)/.exec(r.stdout)?.[1];
  if (!id) return "";
  const nm = await sh("xdotool", ["getwindowname", id]);
  return nm.code === 0 ? nm.stdout.trim() : "";
}

async function guiOp(op, a) {
  ensureDesktop();
  if (op === "gui.open") return await guiOpen(a);
  if (op === "gui.windows") return { windows: await guiWindows(), screenshot_b64: await guiShot() };
  if (op === "gui.shot") return { windows: await guiWindows(), screenshot_b64: await guiShot() };
  if (op === "gui.look") {
    // 窓を開いた直後は、LibreOffice が自分の窓の位置を古いまま答える（部品の座標がタイトルバーの分ずれる）。
    // 入力イベントを 1 回受けると直るので、マウスを 1px 往復させてから読む。
    await sh("xdotool", ["mousemove_relative", "--sync", "1", "0"]);
    await sh("xdotool", ["mousemove_relative", "--sync", "--", "-1", "0"]);
    await sleep(250);
    const r = await sh("python3", ["/opt/ws/atspi_dump.py", String(a.query ?? ""), String(a.max_nodes ?? 260), a.cells ? "cells" : ""], 40000);
    let out = null;
    try { out = JSON.parse(r.stdout.trim().split("\n").pop()); } catch {}
    if (!out) throw guiErr("ATSPI_ERROR", "画面の部品の一覧を取れませんでした", (r.stderr || r.stdout).slice(0, 1500));
    if (!out.ok) throw guiErr("ATSPI_ERROR", String(out.error ?? "画面の部品の一覧を取れませんでした").slice(0, 300));
    return { windows: out.windows, snapshot: String(out.snapshot).slice(0, 9000), count: out.count, truncated: out.truncated, screenshot_b64: await guiShot() };
  }
  if (op === "gui.click") {
    let refs = {};
    try { refs = JSON.parse(fs.readFileSync(GUI_REFS, "utf8")); } catch {}
    const t = refs[String(a.ref)];
    // 手前のモーダルの窓の後ろの部品は、atspi_dump.py が番号を付けない（refs にも入らない）
    if (!t) throw guiErr("BAD_REF", `ref「${a.ref}」は今の画面にありません。gui_look で見直してください`);
    // --sync は付けない: ポインターが既にその座標にあると、動きの完了を待ち続けて 15 秒で失敗する（同じ場所を続けて押したとき）
    const r = await sh("xdotool", ["mousemove", String(t.x), String(t.y), "sleep", "0.15", "click", "1"]);
    if (r.code !== 0) throw guiErr("GUI_ERROR", "クリックできませんでした", r.stderr.slice(0, 500));
    const at = await guiWindowAt();
    await sleep(900);
    return { windows: await guiWindows(), screenshot_b64: await guiShot(), action_note: `「${t.name || t.role}」を押しました。${at ? `（押した所の窓: ${at}）` : ""}` };
  }
  if (op === "gui.type") {
    const win = await guiFocus();
    const r = await sh("xdotool", ["type", "--clearmodifiers", "--delay", "25", "--", String(a.text ?? "")], 90000);
    if (r.code !== 0) throw guiErr("GUI_ERROR", "文字を入れられませんでした", r.stderr.slice(0, 500));
    await sleep(500);
    return { windows: await guiWindows(), screenshot_b64: await guiShot(), action_note: win ? `「${win}」の窓で文字を打ちました。` : "文字を打ちました（前に出ている窓がありません）。" };
  }
  if (op === "gui.key" || op === "gui.save") {
    const win = await guiFocus();
    const key = op === "gui.save" ? "ctrl+s" : xdoKey(a.key);
    const r = await sh("xdotool", ["key", "--clearmodifiers", key]);
    if (r.code !== 0) throw guiErr("GUI_ERROR", `キー「${a.key ?? "ctrl+s"}」を押せませんでした`, r.stderr.slice(0, 500));
    await sleep(op === "gui.save" ? 2500 : 700);
    return { windows: await guiWindows(), screenshot_b64: await guiShot(), action_note: win ? `「${win}」の窓で ${key} を押しました。` : `${key} を押しました（前に出ている窓がありません）。` };
  }
  throw Object.assign(new Error(`unknown op ${op}`), { code: "UNKNOWN_OP" });
}

// ---------- System（ホスト専用） ----------
async function sysOp(op, a) {
  // 世界を立てた直後の確かめ: アプリの画面を開き、返ってきたものを読む。
  // 人物のブラウザーとは別のブラウザーで開くので、Cookie や localStorage は残らない
  if (op === "sys.probe_screen") {
    const { chromium } = await import("playwright-core");
    const probe = await chromium.launch(CHROMIUM);
    try {
      const p = await probe.newPage({ locale: "ja-JP" });
      if (worldTime !== undefined) await p.clock.setFixedTime(worldTime);
      const broken = [];
      p.on("response", (r) => {
        if (r.status() >= 400 && ["script", "stylesheet"].includes(r.request().resourceType())) broken.push({ url: r.url(), status: r.status() });
      });
      let resp;
      try {
        resp = await p.goto(a.url, { waitUntil: "load", timeout: 30000 });
      } catch (e) {
        return { status: null, error: String(e.message).split("\n")[0].slice(0, 300), text: "", broken };
      }
      await p.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
      await p.waitForFunction(() => document.body?.innerText.trim(), null, { timeout: 10000 }).catch(() => {});
      const text = await p.innerText("body").catch(() => "");
      return { status: resp?.status() ?? null, text: text.slice(0, 20000), broken: broken.slice(0, 5) };
    } finally {
      await probe.close();
    }
  }
  // 世界の中からの呼び出し（アプリが立ち上がったかの確かめと、準備・権限の手）
  if (op === "sys.http") {
    // リダイレクトは追わない（ログインの画面へ移すアプリは、3xx が返れば立っている）
    const r = await fetch(a.url, { method: a.method ?? "GET", headers: a.headers, body: a.body, redirect: "manual", signal: AbortSignal.timeout(a.timeoutMs ?? 10000) });
    return { status: r.status, text: (await r.text()).slice(0, 2000) };
  }
  if (op === "sys.files_list") {
    const out = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/^\.~lock\..*#$/.test(e.name)) continue; // LibreOffice の編集中の印は、世界のファイルとして数えない
        else {
          const st = fs.statSync(p);
          const digest = a.digest ? { sha256: createHash("sha256").update(fs.readFileSync(p)).digest("hex") } : {};
          out.push({ path: p, size: st.size, mtime: st.mtime.toISOString(), ...digest });
        }
      }
    };
    try { walk(a.dir); } catch {}
    return { files: out };
  }
  if (op === "sys.clock") {
    if (a.write) writeTime(a.ms);
    worldTime = a.ms;
    if (ctx) await ctx.clock.setFixedTime(worldTime);
    return {};
  }
  // 待っている人の画面が、本人が最後に見たときから変わったかを、見せずに確かめる
  if (op === "sys.watch_screen") {
    watching = true;
    return {};
  }
  if (op === "sys.screen_changed") {
    if (!ctx || !page || page.isClosed() || seenMarks === null) return { changed: false };
    const marks = await page.evaluate(screenMarks).catch(() => null); // 移っている途中なら、次に確かめる
    return { changed: marks !== null && marks !== seenMarks };
  }
  if (op === "sys.ready") return { ok: true, home: HOME, browser: Boolean(ctx) };
  // Checkpoint: ブラウザーの状態（Cookie・localStorage と開いているページの URL）。ブラウザーを起動していなければ空を返す（起動もしない）
  if (op === "sys.browser_state") {
    if (!ctx) return { open: false, url: null, storage_state: null };
    const url = page && !page.isClosed() ? page.url() : null;
    return { open: true, url, storage_state: await ctx.storageState() };
  }
  if (op === "sys.browser_restore") {
    await ensureBrowser();
    const st = a.storage_state;
    if (st?.cookies?.length) await ctx.addCookies(st.cookies);
    let origins = 0;
    for (const o of st?.origins ?? []) {
      if (!o.localStorage?.length) continue;
      try {
        await page.goto(o.origin, { waitUntil: "domcontentloaded", timeout: 15000 });
        await page.evaluate((items) => { for (const it of items) localStorage.setItem(it.name, it.value); }, o.localStorage);
        origins++;
      } catch {}
    }
    events.splice(0); // 戻す途中の通信の出来事は、Actor の行動ではない
    return { cookies: st?.cookies?.length ?? 0, origins };
  }
  throw Object.assign(new Error(`unknown op ${op}`), { code: "UNKNOWN_OP" });
}

async function handle(req) {
  const { op, args = {} } = req;
  if (op.startsWith("browser.")) return await browserOp(op, args);
  if (op.startsWith("fs.")) return await fileOp(op, args);
  if (op.startsWith("gui.")) return await guiOp(op, args);
  if (op.startsWith("mail.") || op === "sys.mail_inject" || op === "sys.mail_query") return await mailOp(op, args);
  if (op.startsWith("sys.")) return await sysOp(op, args);
  throw Object.assign(new Error(`unknown op ${op}`), { code: "UNKNOWN_OP" });
}

// ---------- RPC ループ（直列） ----------
const rl = readline.createInterface({ input: process.stdin });
let chain = Promise.resolve();
rl.on("line", (line) => {
  if (!line.trim()) return;
  chain = chain.then(async () => {
    let req;
    try { req = JSON.parse(line); } catch { return; }
    const t0 = Date.now();
    let res;
    try {
      res = { id: req.id, ok: true, result: await handle(req) };
    } catch (e) {
      res = { id: req.id, ok: false, error: { code: e.code ?? "ERROR", message: String(e.message ?? e).slice(0, 500), detail: e.detail } };
    }
    res.ms = Date.now() - t0;
    res.events = events.splice(0);
    process.stdout.write(JSON.stringify(res) + "\n");
  });
});
rl.on("close", async () => {
  await chain;
  try { await ctx?.close(); } catch {}
  process.exit(0);
});
process.on("uncaughtException", (e) => console.error("uncaught", e));
