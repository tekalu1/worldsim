// Studio の smoke 試験（Playwright）。試験用データ（test/studio-fixture.ts）を tmp に作り、サーバーを立てて 3 画面を一通り操作する。
// 本物の runs/・Docker・LLM は使わない。Dark / Light の両方で、コンソールのエラー・警告が 0 であることも確かめる。
// 使い方: npm run ui:smoke   （先に npm run build が走る。画像を残すなら --shots <dir>）
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { imgLoaded, launch, newPage } from "./ui-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { serveStudio } = await import(pathToFileURL(path.join(ROOT, "dist/src/studio.js")).href);
const { office } = await import(pathToFileURL(path.join(ROOT, "dist/src/embed/office.js")).href);
const { actorTuning, createProvider } = await import(pathToFileURL(path.join(ROOT, "dist/src/llm/index.js")).href);
const { makeFixture, addPhase2bFixture, addPhase3dFixture } = await import(pathToFileURL(path.join(ROOT, "dist/test/studio-fixture.js")).href);
const { serveIntakeAi } = await import(pathToFileURL(path.join(ROOT, "dist/test/intake-ai.js")).href);
const { fake, WORKS } = await import(pathToFileURL(path.join(ROOT, "dist/test/days-ai.js")).href);
const { addDay, intake } = await import(pathToFileURL(path.join(ROOT, "dist/src/intake.js")).href);
const { addIssuesFixture } = await import(pathToFileURL(path.join(ROOT, "dist/test/issues-fixture.js")).href);

const shotsIdx = process.argv.indexOf("--shots");
const shotsDir = shotsIdx > 0 ? path.resolve(process.argv[shotsIdx + 1]) : null;
if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });

const results = [];
let failed = 0;
function check(name, ok, detail = "") {
  results.push({ name, ok });
  if (!ok) failed++;
  console.log(`  ${ok ? "✔" : "✖"} ${name}${!ok && detail ? `  → ${detail}` : ""}`);
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);

/** Run と「止める」が入れ替わってから、次の押しが効くまで（studio.js の SWAP_MS より長く） */
const SWAP = 700;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-ui-smoke-"));
const fx = makeFixture(root);
const srv = await serveStudio({ port: 0, root: fx.root });
const browser = await launch();
let code = 0;

async function pass(theme) {
  console.log(`\n[${theme}]`);
  const { ctx, page, errs } = await newPage(browser, srv.url, { theme, run: "fx-a", mode: "studio" });
  const shot = async (n) => { if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `${theme}-${n}.png`) }); };
  const text = async (sel) => (await page.locator(sel).first().textContent()) ?? "";
  const checkSelection = async (view) => {
    const invalid = page.locator('[aria-selected]:not([role=tab], [role=option], [role=row], [role=gridcell], [role=treeitem], option)');
    eq(`${view}: aria-selected は選択を伝えられる役割にだけ付く`, await invalid.count(), 0);
  };
  try {
    // ---------- Studio ----------
    await page.waitForSelector("#tlBody .clip", { timeout: 10000 });
    check("テーマが効いている", (await page.evaluate(() => document.documentElement.getAttribute("data-theme"))) === (theme === "light" ? "light" : null));
    eq("左: World 1 / Scenario 1 / Run 2", [await page.locator("#listWorlds .item").count(), await page.locator("#listScenarios .item").count(), await page.locator("#listRuns .item").count()], [1, 1, 2]);
    eq("行: Environment + Actor 2 人", await page.locator("#tlBody .lane").count(), 3);
    eq("試行の切り替え #1 #2", await page.locator("#trialSeg [data-trial]").allTextContents(), ["#1", "#2"]);
    check("Environment に Event のクリップがある", (await page.locator("#tlBody .lane").first().locator(".clip").count()) >= 1);
    check("エラーの手に赤の線画アイコン（c-over）が付く", (await page.locator("#tlBody .clip svg.c-over").count()) >= 1);
    check("警告・エラーは丸い点ではなく svg アイコン", (await page.locator("#tlBody .clip .dot, #tlBody .clip .badge").count()) === 0);
    await shot("01-studio");

    await page.click('#tlBody [data-clip="s4"]');
    await page.waitForSelector("#app.drawer-open");
    await imgLoaded(page, ".cap img");
    check("Screen タブに本物の写真が出る", true);
    const capW = await page.locator(".cap img").first().evaluate((e) => e.getBoundingClientRect().width);
    check("引き出しの写真は大きく出る（1600×900 で幅 640px 以上）", capW >= 640, `width ${Math.round(capW)}`);
    await shot("02-drawer-screen");
    await checkSelection("Studio");
    await page.click(".cap img, [data-act='zoom']");
    await page.waitForSelector("#lbVeil.on");
    await imgLoaded(page, "#lbBody img");
    check("画面を押すと拡大（lightbox）が開く", true);
    await shot("03-lightbox");
    await page.keyboard.press("Escape");
    check("Esc で lightbox だけが閉じ、引き出しは残る", !(await page.locator("#lbVeil.on").count()) && (await page.locator("#app.drawer-open").count()) === 1);

    await page.click('#drTabs [data-tab="detail"]');
    const detail = await text("#drBody");
    check("Detail: Actor の考え・Judge の所見が出る", detail.includes("tanaka は click を選んだ") && detail.includes("（観察）"), detail.slice(0, 120));
    const who = await page.locator('#tlHeads .th[aria-current="true"] .nm').textContent();
    check("Detail: 人は id ではなく名前で出る", who !== "tanaka" && (await page.locator("#drBody .kv").first().textContent()).includes(`actor${who}`), who);
    await page.click('#drTabs [data-tab="log"]');
    const raw = await text("#drBody");
    check("JSONL: 記録の生の行が出る", raw.includes('"type":"action_result"') && raw.includes('"step":4'), raw.slice(0, 120));

    await page.keyboard.press("Escape");
    check("Esc で引き出しが閉じる", (await page.locator("#app.drawer-open").count()) === 0);

    await page.click('#tlBody [data-clip="s3"]');
    await page.keyboard.press("ArrowRight");
    const afterRight = await page.locator('#tlBody .clip[aria-current="true"]').first().getAttribute("data-clip");
    check("→ で次のイベントへ移る", afterRight !== "s3", String(afterRight));
    await page.click("#btnPrev");
    check("前へ（#btnPrev）で戻る", (await page.locator('#tlBody .clip[aria-current="true"]').first().getAttribute("data-clip")) !== afterRight);

    const ppm0 = await page.evaluate(() => window.__studio.state.ppm);
    await page.click("#btnZoomIn");
    const ppm1 = await page.evaluate(() => window.__studio.state.ppm);
    await page.click("#btnZoomOut");
    await page.click("#btnZoomOut");
    const ppm2 = await page.evaluate(() => window.__studio.state.ppm);
    check("拡大・縮小で時間軸の幅が変わる", ppm1 > (ppm0 ?? 0) && ppm2 < ppm1, `${ppm0} ${ppm1} ${ppm2}`);
    await page.click("#btnZoomFit");
    check("全体を見る（fit）で全体が収まる", (await page.evaluate(() => { const s = document.getElementById("tlScroll"); return s.scrollWidth <= s.clientWidth + 2; })));

    const clock0 = await text("#clock");
    await page.click("#btnPlay");
    await page.waitForTimeout(900);
    const playing = await page.evaluate(() => window.__studio.state.playing);
    const clock1 = await text("#clock");
    await page.click("#btnPlay");
    check("再生すると時刻が進み、もう一度で止まる", playing && clock1 !== clock0 && !(await page.evaluate(() => window.__studio.state.playing)), `${clock0} → ${clock1}`);

    await page.click('#trialSeg [data-trial="2"]');
    await page.waitForSelector('#trialSeg [data-trial="2"][aria-selected="true"]');
    eq("選択中の試行をタブとして読める", await page.locator("#trialSeg").getByRole("tab", { selected: true }).allTextContents(), ["#2"]);
    await page.waitForSelector("#tlBody .lane");
    eq("試行 #2 に切り替えても 3 行", await page.locator("#tlBody .lane").count(), 3);
    await page.click('#trialSeg [data-trial="1"]');

    // ---------- Analyze（課題が入る前の分析。課題の画面は passIssues） ----------
    await page.click('#modeSeg [data-mode="analyze"]');
    await page.waitForSelector('#anBody [data-act="analyze"]');
    check("Analyze: 課題の入っていない分析では、課題が無いと言わず、分析し直すボタンを出す", !(await text("#anBody")).includes("つまずきは見つからなかった"));

    // ---------- Compare ----------
    await page.click('#modeSeg [data-mode="compare"]');
    await page.waitForSelector("#selA option", { state: "attached" }); // <option> は閉じた select の中では「見えない」扱い
    await page.selectOption("#selA", "fx-a");
    await page.selectOption("#selB", "fx-b");
    await page.waitForSelector("#cmpBody [data-fr]", { timeout: 25000 });
    eq("Compare: 摩擦 3 件（継続・解消・新規）", await page.locator("#cmpBody [data-fr]").count(), 3);
    eq("Compare: 指標 5 つ", await page.locator("#cmpBody .kpi").count(), 5);
    const chips = await page.locator("#cmpBody [data-chip]").allTextContents();
    check("Compare: 見直す前は 3 件とも「見直していない」", ["すべて 3", "見直していない 3"].every((s) => chips.some((c) => c.includes(s))), chips.join("|"));
    const cmpText = await text("#cmpBody");
    check("Compare: 結論に、毎回か重い課題が「まだ残っている所」として出る", (await page.locator("#cmpBody .kv .k").first().textContent()) === "まだ残っている所" && (await page.locator("#cmpBody .kv .v").first().locator("div").count()) >= 1);
    const rows = (await page.locator("#cmpBody [data-fr] .rr").allTextContents()).join("|");
    check("Compare: 起きた回数が出て、場面まで進んだか分からない課題に差（pt）を出さない", ["2 回中 2 回", "2 回中 1 回", "—"].every((s) => rows.includes(s)) && !rows.includes("pt"), rows);
    await page.click('#cmpBody [data-chip="unchecked"]');
    eq("Compare: 「見直していない」で絞る", await page.locator("#cmpBody [data-fr]").count(), 3);
    await page.click('#cmpBody [data-chip="all"]');
    await page.click('#cmpBody [data-fr] >> nth=0');
    await page.waitForSelector("#app.drawer-open");
    await imgLoaded(page, "#drBody .cap img");
    check("Compare: 行を押すと根拠（写真）が引き出しに出る", true);
    await shot("05-compare");
    await checkSelection("Compare");
    // A と B を入れ替え、両方の回で起きた fx-a の課題から移る
    await page.selectOption("#selA", "fx-b");
    await page.selectOption("#selB", "fx-a");
    const both = page.locator("#cmpBody [data-fr]").filter({ has: page.locator(".rt:nth-of-type(3)", { hasText: "2 回中 2 回" }) }).first();
    await both.locator("[data-jump-fr]").click({ timeout: 25000 });
    await page.waitForSelector("#viewStudio.on #tlBody .clip");
    check("Compare: 行の ⤴ で Studio のその時刻へ飛ぶ", (await page.evaluate(() => window.__studio.state.mode)) === "studio");

    await page.waitForSelector('#trace:not([hidden])');
    const seg = page.locator("#trialSeg");
    eq("困りごとから開くと、回の切り替えに起きたかどうかが付き、読み上げの名前にも入る", await seg.getByRole("tab", { name: /^#\d 起きた$/ }).count(), 2);
    const markNos = await page.locator("#tlBody .mk-n").allTextContents();
    check("関わる手の番号がある", markNos.length > 0);
    eq("関わる手の番号は、読み上げで何の番号か分かる", await Promise.all(markNos.map((n) => page.locator("#tlBody").getByRole("button", { name: `関わる手 ${n}`, exact: true }).count())), markNos.map(() => 1));
    await page.click('#trialSeg [data-trial="2"]');
    await page.waitForSelector('#trialSeg [data-trial="2"][aria-selected="true"]');
    await page.waitForSelector("#trace [data-trace='0']");
    check("「起きた」の回を押すと、その回で起きた所の手が開く", (await page.locator('#tlBody .clip[aria-current="true"]').count()) === 1);
    await page.click("#trace [data-trace='0']");
    eq("× で番号だけに戻る", await seg.locator("[data-trial]").allTextContents(), ["#1", "#2"]);

    // ---------- Export ----------
    await page.click("#btnExport");
    await page.waitForSelector("#veil.on");
    const digest = await text("#exBody");
    check("Export: Friction Digest が出る", digest.includes("Friction Digest"), digest.slice(0, 80));
    await page.click("#btnCopy");
    await page.waitForFunction(() => document.getElementById("copyLabel").textContent === "Copied");
    const clip = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n"); // Windows のクリップボードは改行を CRLF にする
    check("Export: Copy でクリップボードに入る", clip === digest && clip.length > 10, `clip=${JSON.stringify(clip.slice(0, 60))} (${clip.length}) digest=${JSON.stringify(digest.slice(0, 60))} (${digest.length})`);
    await page.click('#exTabs [data-ex="playwright"]');
    check("Export: .spec.ts が出る", (await text("#exBody")).includes('test("c1'));
    await page.click('#exTabs [data-ex="diff"]');
    const diff = await text("#exBody");
    check("Export: Compare の差分が出る", diff.includes("fx-a") && diff.includes("fx-b"), diff.slice(0, 120));
    await shot("06-export");
    await page.keyboard.press("Escape");
    check("Esc で Export が閉じる", (await page.locator("#veil.on").count()) === 0);

    // ---------- テーマ ----------
    await page.click("#btnTheme");
    const flipped = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
    check("Dark / Light を切り替えられる", (theme === "light" ? flipped === null : flipped === "light"));
    await page.click("#btnTheme");

    // ---------- Run ボタン（本物の Run は走らせない: 試験用の World は検証で落ちる＝ジョブの開始・監視・失敗の表示を確かめる） ----------
    await page.click('#modeSeg [data-mode="analyze"]');
    await page.click("#btnRun");
    const [sent] = await Promise.all([page.waitForRequest((r) => r.method() === "POST" && r.url().includes("/api/run")), page.click("#btnRunGo")]);
    eq("Run: 結果を見るタブの窓から、見えている設定で流れ、窓は閉じる", [sent.postDataJSON(), await page.locator("#runVeil.on").count()], [{ world: "fx_world", scenario: "fx_scenario", n: 1, llm: "scripted" }, 0]);
    await page.waitForFunction(() => document.getElementById("ctxName").textContent.includes("失敗した"), null, { timeout: 20000 });
    await page.click('#modeSeg [data-mode="studio"]');
    await page.waitForTimeout(SWAP);
    // 1 回目の「失敗した」が消えるのを見てから、2 回目の終わりを待つ（残っている間に先へ進まない）
    await Promise.all([page.waitForFunction(() => !document.getElementById("ctxName").textContent.includes("失敗した"), null, { timeout: 20000 }), page.click("#btnRun")]);
    check("Run: Studio のタブでは、窓を開かずに流れる", (await page.locator("#runVeil.on").count()) === 0);
    await page.waitForFunction(() => document.getElementById("ctxName").textContent.includes("失敗した"), null, { timeout: 20000 });
    const ctxName = await text("#ctxName");
    check("Run: ボタンでジョブが始まり、失敗はヘッダーに赤の線画アイコンで出る", ctxName.includes("失敗した") && (await page.locator("#ctxName svg.c-over").count()) === 1, ctxName);
    check("Run: 失敗した Run のフォルダーは一覧に増えない", (await page.locator("#listRuns .item").count()) === 2);
    await shot("07-run-failed");
  } catch (e) {
    check(`操作の途中で止まった: ${String(e.message).split("\n")[0]}`, false);
    if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `${theme}-FAILED.png`) }).catch(() => {});
  }
  check(`コンソールのエラー・警告・失敗した要求が 0（${theme}）`, errs.length === 0, errs.join(" / "));
  await ctx.close();
}

// ---------- Phase 2b: 分岐の Run・Checkpoint・デスクトップの手（別の runs/ と別のサーバー。Run が 5 つ入る） ----------
const root2 = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-ui-smoke2b-"));
const fx2 = makeFixture(root2);
addPhase2bFixture(fx2);
addPhase3dFixture(fx2);
const srv2 = await serveStudio({ port: 0, root: fx2.root });
const SENTINEL = (await import(pathToFileURL(path.join(ROOT, "dist/test/studio-fixture.js")).href)).SENTINEL_TOKEN;

async function pass2b(theme) {
  console.log(`\n[${theme} · 分岐・Checkpoint・デスクトップ]`);
  const { ctx, page, errs } = await newPage(browser, srv2.url, { theme, run: "fx-br" });
  const shot = async (n) => { if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `${theme}-${n}.png`) }); };
  const text = async (sel) => (await page.locator(sel).first().textContent()) ?? "";
  const st = () => page.evaluate(() => ({ run: window.__studio.state.runId, mode: window.__studio.state.mode, tab: window.__studio.state.tab, sel: window.__studio.state.sel.studio && window.__studio.state.sel.studio.key }));
  try {
    await page.waitForSelector("#tlBody .clip", { timeout: 10000 });
    // 一覧: 分岐の Run は親の直後に 1 段下げて、分岐の印と時刻を付ける
    const order = await page.locator("#listRuns .item").evaluateAll((els) => els.map((e) => ({ id: e.dataset.run, child: e.classList.contains("child") })));
    const ip = order.findIndex((o) => o.id === "fx-cp"), ib = order.findIndex((o) => o.id === "fx-br");
    check("Runs: 分岐の Run（fx-br）は親（fx-cp）の直後に 1 段下げて並ぶ", ib === ip + 1 && order[ib].child && !order[ip].child, JSON.stringify(order));
    const brItem = page.locator('#listRuns [data-run="fx-br"]');
    check("Runs: 分岐の印（線画アイコン）と分岐の時刻 @09:05 が付く", (await brItem.locator('svg use[href="#i-branch"]').count()) === 1 && (await brItem.textContent()).includes("@09:05"), await brItem.textContent());
    check("ヘッダーに「← 親の Run @時刻」が出る", /fx-br（動かした 1 回）← fx-cp @09:05/.test(await text("#ctxName")), await text("#ctxName"));

    // タイムライン: Environment の行に分岐の印（軸の始まり＝分岐の時刻）
    const brClip = page.locator('#tlBody .lane >> nth=0').locator(".clip.branch");
    eq("Environment に分岐の印が 1 つ", await brClip.count(), 1);
    check("分岐の印は軸の左端にある（Run の軸は分岐の時刻から始まる）", (await brClip.evaluate((e) => e.offsetLeft)) < 120);
    check("分岐の印の中は「分岐 ← 親」", (await brClip.textContent()).includes("分岐") || (await brClip.getAttribute("title") || "").includes("分岐"), await brClip.textContent());
    await shot("2b-01-branch-studio");

    // 引き出し: 分岐の印を押すと Detail が開く（画面は無いので Screen にはしない）
    await brClip.click();
    await page.waitForSelector("#app.drawer-open");
    const s1 = await st();
    check("分岐の印を押すと Detail タブで開く", s1.tab === "detail" && s1.sel === "branch", JSON.stringify(s1));
    const d1 = await text("#drBody");
    check("Detail: 親の Run・Checkpoint・分岐の時刻・Scenario の変更", ["fx-cp", "t-0905", "09:05", "fx_scenario_b", "親は fx_scenario"].every((s) => d1.includes(s)), d1.slice(0, 200));
    check("Detail: 足した Event と、使わなかった Event（理由つき）", d1.includes("late-reminder") && d1.includes("deploy-notice") && d1.includes("親で起きた後"), d1.slice(0, 300));
    check("Detail: 復元の結果（Restore）と検査（Restore check）が出る", d1.includes("Restore") && ["mail_count", "pleiad_reachable", "volume_hash"].every((s) => d1.includes(s)), d1.slice(0, 300));
    check("Detail: トークンは伏せたまま（token=***）で、秘密の見本は出ない", d1.includes("token=***") && !d1.includes(SENTINEL));
    await shot("2b-02-branch-detail");

    // 親へ: 親の Run の Checkpoint を開く
    await page.click('#drBody [data-open-run="fx-cp"]');
    await page.waitForFunction(() => window.__studio.state.runId === "fx-cp" && window.__studio.state.sel.studio && window.__studio.state.sel.studio.key === "et-0905");
    const s2 = await st();
    check("「親の Run を開く」で fx-cp の Checkpoint t-0905 が選ばれる", s2.run === "fx-cp" && s2.sel === "et-0905" && s2.tab === "detail", JSON.stringify(s2));
    const d2 = await text("#drBody");
    check("Checkpoint の Detail: 目録（trigger・サイズ・Event 数。件数も id の配列も読め、undefined が出ない）", ["t-0905", "at 09:05", "2.0 MB", "1 件", "late-reminder"].every((s) => d2.includes(s)) && !d2.includes("undefined"), d2.slice(0, 300));
    check("Checkpoint の Detail: 分かれた Run（fx-br）が並び、中身は配らないと明記", (await page.locator('#drBody [data-open-run="fx-br"]').count()) === 1 && d2.includes("配らない") && !d2.includes(SENTINEL), d2.slice(0, 300));
    eq("親の Environment に Checkpoint の印が 2 つ（取れた・取れず）", await page.locator("#tlBody .clip.checkpoint").count(), 2);
    check("取れなかった Checkpoint は警告の線画アイコン", (await page.locator('#tlBody [data-clip="et-1500"] svg.c-hot').count()) === 1);
    await shot("2b-03-checkpoint-detail");

    // 子へ: 分かれた Run の分岐の印へ戻る
    await page.click('#drBody [data-open-run="fx-br"]');
    await page.waitForFunction(() => window.__studio.state.runId === "fx-br" && window.__studio.state.sel.studio && window.__studio.state.sel.studio.key === "branch");
    check("分かれた Run のボタンで fx-br の分岐の印へ戻れる", (await st()).run === "fx-br");

    // JSONL: 分岐の目録は JSON のまま
    await page.click('#drTabs [data-tab="log"]');
    const j1 = await text("#drBody");
    check("JSONL: run_meta.json（branch）と branch_restored の事実が出る", j1.includes('"checkpoint_id": "t-0905"') && j1.includes('"type":"branch_restored"'), j1.slice(0, 200));
    await page.keyboard.press("Escape");

    // デスクトップの手: 一覧から fx-gui を開く
    await page.click('#listRuns [data-run="fx-gui"]');
    await page.waitForFunction(() => window.__studio.state.runId === "fx-gui" && document.getElementById("ctxName").textContent.includes("fx-gui") && document.querySelector('#tlBody svg use[href="#i-window"]'));
    check("Actor の行のホバーに「GUI 5」（デスクトップの手の数）が出る", ((await page.locator("#tlHeads .th[title]").first().getAttribute("title")) || "").includes("GUI 5"));
    check("その行にデスクトップの操作の成功数がホバーで出る", ((await page.locator("#tlHeads .th[title]").first().getAttribute("title")) || "").includes("4/5 成功"));
    check("デスクトップの操作が失敗した Actor は、行の見出しに警告の印が付く（細い手の中では見えないため）", (await page.locator("#tlHeads .th .nm svg.c-hot").count()) === 1);
    const icons = await page.locator("#tlBody .lane >> nth=1").locator(".clip svg use").evaluateAll((us) => us.map((u) => u.getAttribute("href")));
    check("デスクトップの手は専用の線画アイコン（窓・目・保存…）で見分けられる", ["#i-window", "#i-save", "#i-type"].every((i) => icons.includes(i)), icons.join(","));
    check("失敗したデスクトップの手（BAD_REF）に赤の線画アイコン", (await page.locator('#tlBody [data-clip="s3"] svg.c-over').count()) >= 1);
    await page.click('#tlBody [data-clip="s2"]');
    await page.waitForSelector("#app.drawer-open");
    await page.click('#drTabs [data-tab="screen"]');
    await imgLoaded(page, ".cap img");
    const d3 = await text("#drBody");
    check("デスクトップのスクショが、ブラウザーと同じ Screen タブに出る（窓の題つき）", d3.includes("LibreOffice Calc") && d3.includes("desktop") && (await page.locator('#drBody .apps svg use[href="#i-window"]').count()) >= 1, d3.slice(0, 200));
    await shot("2b-04-gui-screen");
    await page.click('#tlBody [data-clip="s3"]');
    await page.click('#drTabs [data-tab="detail"]');
    const d4 = await text("#drBody");
    check("Detail: デスクトップの手の失敗（error_code・rtt）", d4.includes("BAD_REF") && d4.includes("rtt") && d4.includes("desktop"), d4.slice(0, 200));
    await shot("2b-05-gui-detail");
  } catch (e) {
    check(`操作の途中で止まった（2b）: ${String(e.message).split("\n")[0]}`, false);
    if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `${theme}-2b-FAILED.png`) }).catch(() => {});
  }
  check(`コンソールのエラー・警告・失敗した要求が 0（${theme}・2b）`, errs.length === 0, errs.join(" / "));
  await ctx.close();
}

// ---------- Phase 3d: 待つ・見回りのまとまり（fx-idle。srv2 に同居） ----------
async function pass3d(theme) {
  console.log(`\n[${theme} · 待つ・見回りのまとまり]`);
  const { ctx, page, errs } = await newPage(browser, srv2.url, { theme, run: "fx-idle" });
  const shot = async (n) => { if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `${theme}-${n}.png`) }); };
  const sel = () => page.evaluate(() => window.__studio.state.sel.studio && window.__studio.state.sel.studio.key);
  try {
    await page.waitForSelector("#tlBody .clip", { timeout: 10000 });
    const tanaka = page.locator("#tlBody .lane >> nth=1");
    eq("田中の続く小さな手は 2 つのまとまり（×4・×2）", await tanaka.locator(".clip.grp").evaluateAll((els) => els.map((e) => e.dataset.n)), ["4", "2"]);
    check("まとめた中の手は時間軸に出ない（s1〜s4・s6・s7）", (await page.locator('#tlBody [data-clip="s2"], #tlBody [data-clip="s3"], #tlBody [data-clip="s6"]').count()) === 0);
    check("まとめない手（click）はそのまま出る", (await page.locator('#tlBody [data-clip="s5"]').count()) === 1);
    eq("佐藤の 1 つだけの wait はまとめない", [await page.locator("#tlBody .lane >> nth=2").locator(".clip.grp").count(), await page.locator('#tlBody [data-clip="s8"]').count()], [0, 1]);
    const g1 = page.locator('#tlBody [data-clip="g1"]');
    check("まとまりの名前は「待つ・見回り ×4」", ((await g1.textContent()) || "").replace(/\s+/g, "").includes("待つ・見回り×4"), await g1.textContent());
    check("中の警告（同じ手の繰り返し）は、まとめた後も線画アイコンで見える", (await g1.locator("svg.c-hot").count()) === 1 && (await page.locator('#tlBody [data-clip="g6"] svg.c-hot').count()) === 0);
    check("まとまりにホバーすると、時刻の範囲と詰まった理由が出る", ((await g1.getAttribute("title")) || "").includes("repeated_action"), await g1.getAttribute("title"));
    await shot("3d-01-groups");

    await g1.click();
    await page.waitForSelector("#app.drawer-open");
    eq("まとまりを押すと引き出しに中の手が 4 つ並ぶ", await page.locator("#drBody [data-pick]").evaluateAll((els) => [...new Set(els.map((e) => e.dataset.pick))]), ["s1", "s2", "s3", "s4"]);
    check("引き出しの写真はまとまりの最後の手（look）のもの", (await page.locator(".cap img").count()) === 1);
    await shot("3d-02-group-drawer");

    await page.click('#drBody [data-pick="s3"]');
    await page.waitForFunction(() => window.__studio.state.sel.studio && window.__studio.state.sel.studio.key === "s3");
    eq("中の手を選ぶと、まとまりが開いて手が並ぶ", [await page.locator('#tlBody [data-clip="g1"]').count(), await page.locator('#tlBody [data-clip="s3"][aria-current="true"]').count()], [0, 1]);
    await page.click('#drTabs [data-tab="detail"]');
    const d = (await page.locator("#drBody").textContent()) || "";
    check("中の手の Detail に警告の事実が出る", d.includes("repeated_action"), d.slice(0, 200));
    await page.keyboard.press("Escape");
    await page.keyboard.press("ArrowRight");
    eq("→ キーで開いたまとまりの中の次の手へ", await sel(), "s4");
    await page.keyboard.press("ArrowRight");
    eq("→ キーでまとまりの外の次の手（click）へ", await sel(), "s5");
    await page.keyboard.press("ArrowRight");
    eq("→ キーで次のまとまりへ（閉じたまま 1 つ）", await sel(), "g6");
    await shot("3d-03-member");

    // 時刻の線を動かした後の前後の手。手の並びは g1(10s)・s8(12s)・s5(30s)・g6(35s)・s9 と s10(どちらも 300s)
    const clock = () => page.evaluate(() => window.__studio.state.t);
    const t0 = await page.evaluate(() => window.__studio.state.t - 35000); // いま g6（35 秒の手）を選んでいる
    const rulerPoint = async (sec) => {
      const box = await page.locator("#tlBody .ruler").boundingBox();
      const pxPerSec = (await page.locator('#tlBody [data-clip="s10"]').evaluate((e) => e.offsetLeft)) / 300;
      return [box.x + sec * pxPerSec, box.y + box.height / 2];
    };
    const moveLine = async (sec) => page.mouse.click(...(await rulerPoint(sec)));
    const stepFrom = async (key, button) => {
      await page.click(`#tlBody [data-clip="${key}"]`);
      await page.keyboard.press("Escape");
      return async (act) => { await act(); await page.click(button); return sel(); };
    };

    let go = await stepFrom("s5", "#btnNext");
    eq("線を前へ戻した後の「次」は、線の位置の次の手へ", await go(() => moveLine(1)), "g1");

    go = await stepFrom("s5", "#btnPrev");
    const drag = async () => {
      await page.mouse.move(...(await rulerPoint(60)));
      await page.mouse.down();
      await page.mouse.move(...(await rulerPoint(150)), { steps: 5 });
      await page.mouse.up();
    };
    eq("線をドラッグした後の「前」は、線の位置の前の手へ", await go(drag), "g6");

    go = await stepFrom("s5", "#btnNext");
    eq("線が最後の手の後ろなら、「次」はどこへも行かない", await go(() => moveLine(500)), "s5");
    await page.click("#btnPrev");
    eq("線が最後の手の後ろなら、「前」は最後の手へ", await sel(), "s10");
    await page.click("#btnPrev");
    eq("同じ時刻の手は「前」で 1 つずつ戻る", await sel(), "s9");
    await page.click("#btnNext");
    eq("同じ時刻の手は「次」で 1 つずつ進む", await sel(), "s10");
    await moveLine(100);
    await page.click("#btnNext");
    eq("線の先が同じ時刻の 2 手なら、「次」は 1 つ目へ", await sel(), "s9");

    // 閉じたまとまりの中の手を選んだまま線を動かす
    await page.click('#tlBody [data-clip="g1"]');
    await page.click('#drBody [data-pick="s2"]');
    await page.waitForSelector('#tlBody [data-clip="s2"][aria-current="true"]');
    await moveLine(32);
    eq("線を動かしただけでは、選んだ手の印と開いた中身は変わらない", [await sel(), await page.locator('#tlBody [data-clip="s2"][aria-current="true"]').count(), await page.locator("#app.drawer-open").count()], ["s2", 1, 1]);
    await page.click("#btnPrev");
    eq("中の手を選んだまま線を先へ動かした後の「前」は、線の位置の前の手へ", await sel(), "s5");
    await page.keyboard.press("Escape");

    go = await stepFrom("s8", "#btnPrev");
    const play = async () => {
      await page.click("#btnPlay");
      await page.waitForFunction((min) => window.__studio.state.t > min, t0 + 45000);
      await page.click("#btnPlay");
    };
    eq("再生して止めた後の「前」は、線の位置の前の手へ", await go(play), "g6");
    eq("手を移ると、線はその手の所へ戻る", await clock(), t0 + 35000);
  } catch (e) {
    check(`操作の途中で止まった（3d）: ${String(e.message).split("\n")[0]}`, false);
    if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `${theme}-3d-FAILED.png`) }).catch(() => {});
  }
  check(`コンソールのエラー・警告・失敗した要求が 0（${theme}・3d）`, errs.length === 0, errs.join(" / "));
  await ctx.close();
}

// ---------- 課題（Analyze の一覧・根拠・聞くこと、Studio の 1 日、Compare の天秤）。別の runs/ と別のサーバー ----------
const root3 = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-ui-smoke-issues-"));
const fx3 = makeFixture(root3);
addIssuesFixture(fx3);
const ANALYSIS = JSON.parse(fs.readFileSync(path.join(fx3.runsDir, "fx-issues", "analysis.json"), "utf8"));
const VIEW = ANALYSIS.issues;
// 席を離れていた間は、手の無い時間として記録に入ることがある。2 回目の試行をその形にする
const AWAY = VIEW.days.filter((d) => d.trial === 2).flatMap((d) => d.acts.filter((a) => a.act === "away"));
for (const a of AWAY) a.steps = [];
// 締め切りの重なる仕事の名前。前に送った人の行が付くことも、名前だけのこともある。最後の締め切りは、描く範囲の後に来ることがある
const DUE = VIEW.issues.find((x) => x.size.of === "due"), JOBS = ["請求書の送付", "会議の資料", "とても長い名前の、支払いの一覧と振り込みの予定を合わせた表（17:00 まで）"];
Object.assign(DUE.evidence.span, { cases: [`a@example.test\n${JOBS[0]}`, ...JOBS.slice(1)], dues: VIEW.days.find((d) => d.trial === 1 && d.actor === DUE.actor).dues });
DUE.evidence.to = DUE.evidence.span.to - 15 * 60000;
// 連絡の seen は 3 通り: 見た時刻・null（最後まで開いていない）・欄なし（見たかどうかが記録に無い）
const SEEN3 = VIEW.issues.find((x) => x.size.of === "asked"), TOLD = SEEN3.evidence.list, UNSEEN = VIEW.issues.find((x) => x.size.of === "unseen");
TOLD[1].seen = null;
delete TOLD[2].seen;
const VOICE = { ...structuredClone(UNSEEN), id: "voice", title: "高橋の声が、佐藤に届いていない" };
VOICE.evidence.list[0].place = "voice";
// 何度も席を立つ課題と、書類を書いた人が困っている人と別の課題
const OUT = VIEW.days.find((d) => d.trial === 1 && d.actor === "takahashi").acts.filter((a) => a.act === "away").map(({ from, to }) => ({ from, to }));
const TRIPS = { ...structuredClone(UNSEEN), id: "trips", kind: "effort", actor: "takahashi", title: "物を運ぶたびに席を立つ", size: { of: "away", value: 70, unit: "min" }, counted: OUT, evidence: { type: "messages", trial: 1, people: ["takahashi"], list: [{ own: "takahashi", at: OUT[0].from, text: "届いた品を運ぶ", act: "away" }] } };
const WRITER = { ...structuredClone(VIEW.issues.find((x) => x.size.of === "find")), id: "writer", actor: "ito", title: "ほかの人が書いた返事を待っている" };
VIEW.issues.push(VOICE, TRIPS, WRITER);
// 1 つの課題の中に、同じ人への同じ問いが 2 回あることがある（ほかの課題との重なりは、上の写しにある）
VIEW.issues[3].asks.push({ ...VIEW.issues[3].asks[0] });
// 職場の外の相手には役がない
const outside = "受付窓口";
VIEW.issues[3].asks.push({ to: outside, text: "いつ受け付けますか。" });
const asksOf = (x) => x.asks.filter((a, i) => x.asks.findIndex((b) => b.to === a.to && b.text === a.text) === i);
// 説明が、初めの回でない回の話のことがある
VIEW.issues.find((x) => x.note).note.trial = 2;
fs.writeFileSync(path.join(fx3.runsDir, "fx-issues", "analysis.json"), JSON.stringify(ANALYSIS));
{
  // 比べる相手は、同じ記録の写し。天秤の傾きは、比較の結果の burden だけを替えて見る
  const wj = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v)); };
  const rows = [{ of: "copy", a: 57, b: 19, unit: "min", share: 0.7 }, { of: "interrupt", a: 7, b: 2, unit: "times", share: 0.3 }, { of: "due", a: 3, b: 3, unit: "times" }];
  for (const [name, verdict] of [["fx-light", "a"], ["fx-even", "unclear"], ["fx-heavy", "b"]]) {
    fs.cpSync(path.join(fx3.runsDir, "fx-issues"), path.join(fx3.runsDir, name), { recursive: true });
    wj(path.join(fx3.runsDir, name, "analysis.json"), { ...ANALYSIS, aggregate: { ...ANALYSIS.aggregate, run_id: name } });
    const c = ANALYSIS.clusters[0];
    wj(path.join(fx3.runsDir, `compare-fx-issues-vs-${name}`, "compare.json"), {
      a: "fx-issues", b: name, match: { method: "cause" }, metrics: [], goals: [], recheck: null,
      frictions: [{ status: "unchecked", a: c, b: c, delta: 0 }],
      burden: { verdict, rows: verdict === "unclear" ? rows.map(({ share, ...r }) => r) : rows, reasons: verdict === "unclear" ? [] : [{ title: "同じ数を 2 か所に書く", text: "控えと一覧の両方に、同じ数を書き写す。", quotes: ["控えにも書く"], counts: ["copy"] }], asked: null },
    });
  }
}
// 根拠の絵の形が決まらない課題。evidence が無くても、関わった手は出す。並べるのに使った値（weight）が無い、前の版の分析でもある
const BARE = VIEW.issues.find((x) => x.kind === "gap" && x.refs[0].steps.length);
{
  const dir = path.join(fx3.runsDir, "fx-bare");
  fs.cpSync(path.join(fx3.runsDir, "fx-issues"), dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "analysis.json"), JSON.stringify({ ...ANALYSIS, aggregate: { ...ANALYSIS.aggregate, run_id: "fx-bare" }, issues: { ...VIEW, issues: [{ ...BARE, evidence: null, weight: undefined }] } }));
  // 記録の World と Scenario が、一覧に無い Run でもある
  const sum = path.join(dir, "summary.json");
  fs.writeFileSync(sum, JSON.stringify({ ...JSON.parse(fs.readFileSync(sum, "utf8")), world: "elsewhere", scenario: "another_day" }));
}
const OLD_LACK = "佐藤から高橋への連絡が無い", LACKING = VIEW.issues.find((x) => x.evidence.outputs?.some((o) => o.doc.lacks)); // 書類に無かったことのある課題
// 数えた位置と、矢印の分が何の量かを持たない、前の版の分析。1 日が複数ある Run の課題（その 1 日を動かしたのは 1 回だけ）も 1 つ入れる
{
  const dir = path.join(fx3.runsDir, "fx-old"), old = structuredClone(VIEW);
  fs.cpSync(path.join(fx3.runsDir, "fx-issues"), dir, { recursive: true });
  for (const x of old.issues) {
    delete x.counted;
    for (const o of x.evidence.outputs ?? []) delete o.of;
    // 「無い」ことの欄も無く、書類の文の中にある
    for (const d of [...(x.evidence.sources ?? []), ...(x.evidence.outputs ?? []).map((o) => o.doc)]) if (d.lacks) { d.fields.push({ text: OLD_LACK, words: [[0, OLD_LACK.length]] }); delete d.lacks; }
    if (x.size.unit === "trials") Object.assign(x, { n: 1, trials: [2] });
  }
  fs.writeFileSync(path.join(dir, "analysis.json"), JSON.stringify({ ...ANALYSIS, aggregate: { ...ANALYSIS.aggregate, run_id: "fx-old" }, issues: old }));
}
const srv3 = await serveStudio({ port: 0, root: fx3.root });

async function passBare() {
  console.log(`\n[根拠の絵の無い課題]`);
  const { ctx, page, errs } = await newPage(browser, srv3.url, { theme: "dark", run: "fx-bare", width: 1280, height: 800 });
  try {
    await page.waitForSelector("#fig .hand");
    eq("根拠の絵が無い課題では、関わった手を並べる", await page.locator("#fig .hand").count(), new Set(BARE.refs[0].steps).size);
    eq("並べるのに使った値の無い分析では、棒を出さず、大きさの文字はそのまま出す", [await page.locator("#anBody .fr-row.is").count(), await page.locator("#anBody .vl .wt").count(), (await page.locator("#anBody .vl").textContent()).length > 0], [1, 0, true]);
    const marked = () => page.locator('#listWorlds [aria-current="true"], #listScenarios [aria-current="true"]').evaluateAll((l) => l.map((e) => e.textContent));
    eq("見ている Run の World と Scenario が一覧に無ければ、どれも選ばれた色にしない", await marked(), []);
    await page.click("#btnRun");
    check("World と Scenario を選ぶまでは、次の Run の窓から流せない", await page.locator("#btnRunGo").isDisabled());
    await page.selectOption("#rwWorld", "fx_world");
    await page.selectOption("#rwScenario", "fx_scenario");
    check("窓で World と Scenario を選ぶと、流せる", await page.locator("#btnRunGo").isEnabled());
    await page.keyboard.press("Escape");
    await page.click('#listRuns [data-run="fx-issues"]');
    await page.waitForFunction(() => window.__studio.state.runId === "fx-issues");
    eq("一覧にあれば、その World と Scenario が選ばれた色になる", await marked(), ["fx_world", "fx_scenario"]);
    eq("画面のエラーが出ない", errs, []);
  } catch (e) {
    check(`操作の途中で止まった（根拠の絵の無い課題）: ${String(e.message).split("\n")[0]}`, false);
  } finally { await ctx.close(); }
}

async function passOld() {
  console.log(`\n[前の版の分析]`);
  const { ctx, page, errs } = await newPage(browser, srv3.url, { theme: "dark", run: "fx-old", width: 1280, height: 800 });
  const open = (x) => page.click(`#anBody [data-is="${x.id}"]`), texts = (sel) => page.locator(sel).allInnerTexts();
  try {
    await page.waitForSelector("#anBody [data-is]");
    await open(INTERRUPT);
    eq("数えた位置の無い分析では、割り込みの数だけを出し、印は出さない", [(await texts("#fig .big"))[0], await page.locator("#fig .day .lane").count(), await page.locator("#fig .day .up").count()], ["割り込み 7 回", 1, 0]);
    await open(TRIPS);
    eq("席を立つ課題は、根拠に挙がった所をそのまま出す", [await page.locator("#fig .trips").count(), await page.locator("#fig .mq .own").count()], [0, 1]);
    await open(VIEW.issues[0]);
    eq("何の量か分からない矢印の分は、出さない", [await page.locator("#fig .hop").count(), await page.locator("#fig .hop .sz").count()], [3, 0]);
    const app = VIEW.issues.find((x) => x.size.unit === "trials");
    eq("1 日が複数ある Run では、その 1 日を動かした回数で言う", [await page.locator(`#anBody [data-is="${app.id}"] .vl .sz`).textContent(), await page.locator(`#anBody [data-is="${app.id}"] .runs i`).evaluateAll((l) => l.map((e) => e.className)), await page.locator("#ctxName .ctx-n").innerText()], ["同じ 1 日を動かした 1 回中 1 回で発生。", ["on"], "（3 回）"]);
    await open(LACKING);
    eq("「無い」ことの欄が無い分析では、今までどおり書類の文として出す", [(await texts("#fig .card .fld")).filter((t) => t === OLD_LACK).length, await page.locator("#fig .lk").count()], [3, 0]);
    eq("画面のエラーが出ない", errs, []);
  } catch (e) {
    check(`操作の途中で止まった（前の版の分析）: ${String(e.message).split("\n")[0]}`, false);
  } finally { await ctx.close(); }
}

// ---------- 流す・止める（Docker の要らない World を、本物の CLI で流す。AI は、初めの何回かだけ答えて黙る偽の API） ----------
const root4 = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-ui-smoke4-"));
const ai = { left: 0, open: 0, calls: 0 };
const api = http.createServer((req, res) => {
  ai.open++;
  ai.calls++;
  res.on("close", () => ai.open--);
  req.resume();
  if (ai.left-- > 0) res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ thought: "", action: { type: "wait", minutes: 20 } }) }], stop_reason: "end_turn", usage: {} }));
});
await new Promise((r) => api.listen(0, "127.0.0.1", r));
const aiEnv = { WORLDSIM_LLM: "api", WORLDSIM_ANTHROPIC_API_KEY: "test-key", WORLDSIM_ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.address().port}` };
Object.assign(process.env, aiEnv);
{
  const put = (f, v) => { fs.mkdirSync(path.dirname(path.join(root4, f)), { recursive: true }); fs.writeFileSync(path.join(root4, f), JSON.stringify(v)); };
  put("worlds/desk.yaml", office({ name: "desk", people: [{ id: "mori", name: "森", role: "受付", goal: "返事をする" }, { id: "hara", name: "原", role: "係長", goal: "確かめる" }] }));
  put("scenarios/morning.yaml", { name: "morning", start: "09:00", stop: { at: "12:00" }, events: [{ id: "ask", type: "external", at: "09:01", action: { kind: "mail", from: "guest@guest.example.test", to: ["mori@example.test"], subject: "質問", body: "開いていますか。" } }] });
  const claude = createProvider({ kind: "claude", ...actorTuning() }).name;
  const past = (id, wall_min, more = {}, llm_provider = claude, world = "desk") => {
    put(`runs/${id}/summary.json`, { world, scenario: "morning", runs: 1, wall_ms: wall_min * 60000, trials: [{ status: "ok" }], totals: {}, ...more });
    put(`runs/${id}/trial-01/run_meta.json`, { world, scenario: "morning", stop_reason: "stop_time", llm_provider, wall_ms: wall_min * 60000 });
  };
  past("past-1", 70);
  past("past-2", 75);
  past("past-3", 90);
  past("past-stopped", 1, { stopped: true });
  past("past-broken", 1, { trials: [{ status: "error" }] });
  past("past-other-llm", 1, {}, "claude-cli:other:isolated");
  past("past-gone", 1, {}, claude, "gone");
}
const srv4 = await serveStudio({ port: 0, root: root4 });

async function passStop(theme) {
  console.log(`\n[流す・止める: ${theme}]`);
  const { ctx, page, errs } = await newPage(browser, srv4.url, { theme, run: "past-gone", mode: "studio", width: 1280, height: 800 });
  const shot = async (n) => { if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `stop-${theme}-${n}.png`) }); };
  const posts = [];
  page.on("request", (r) => { if (r.method() === "POST") posts.push(new URL(r.url()).pathname); });
  let asked = 0;
  page.on("dialog", (d) => { asked++; void d.dismiss(); });
  const run = page.locator("#btnRun"), label = () => page.locator("#runLabel").textContent();
  const est = async () => ((await page.locator("#runEst").isVisible()) ? page.locator("#runEst").innerText() : null);
  const box = () => run.evaluate((e) => { const b = e.getBoundingClientRect(); return [b.left, b.top, b.width, b.height].map(Math.round); });
  const becomes = (want) => page.waitForFunction((w) => document.getElementById("runLabel").textContent === w, want, { timeout: 60000 });
  const running = page.locator('#listRuns .item:has([aria-label="実行中"])'), stopped = page.locator('#listRuns .item[data-run^="ui-"]:has([aria-label="途中で止めた"])');
  try {
    await page.waitForSelector("#listRuns .item");
    await page.waitForFunction(() => window.__studio.state.runId === "past-gone");
    eq("World を選んでいない間は、Run を押せない", [await label(), await run.isDisabled(), await est()], ["Run", true, null]);
    await page.click("#listWorlds .item");
    await page.click("#listScenarios .item");
    await page.waitForFunction(() => !document.getElementById("btnRun").disabled);
    eq("前の Run の無い LLM では、目安の時間を出さない", await est(), null);
    await page.click("#btnLlm");
    eq("目安の時間は、最後まで流れた同じ条件の Run の真ん中の値", await est(), "約 1 時間 15 分");
    await page.click("#btnN");
    eq("前の Run の無い試行回数では、目安の時間を出さない", await est(), null);
    await page.evaluate(() => { window.__studio.state.n = 1; window.__studio.renderAll(); });

    const before = await stopped.count(), at = await box();
    ai.left = 4;
    await run.dblclick();
    await becomes("止める");
    eq("Run を押すと、同じ場所・同じ大きさで「止める」になり、フォーカスが残る", [await box(), await page.evaluate(() => document.activeElement.id), await est()], [at, "btnRun", null]);
    await page.waitForFunction(() => (window.__studio.state.runId || "").startsWith("ui-") && document.querySelectorAll('#tlBody .clip:not(.env)').length > 0, null, { timeout: 60000 });
    const now = await page.evaluate(() => ({ line: document.querySelector("#tlBody .playhead").offsetLeft, wide: document.getElementById("tlBody").offsetWidth }));
    check("流している Run が開き、記録が増えるたびに描き足され、時刻の線は記録の先頭にある", now.line > 0 && now.line < now.wide / 2, JSON.stringify(now));
    eq("一覧に、流している印が 1 つ付く", await running.count(), 1);
    await shot("running");
    for (let i = 0; i < 100 && !ai.open; i++) await page.waitForTimeout(100);
    check("AI の返事を待っている", ai.open === 1);
    eq("確かめの窓は出ない。二度押しでも、流れるのは 1 回で、止まらない", [asked, posts], [0, ["/api/run"]]);

    await page.click('#modeSeg [data-mode="compare"]');
    eq("ほかのタブを見ていても、止められる", await label(), "止める");
    await run.click();
    eq("止まるまでは、押せない形で待つ", [await run.getAttribute("aria-disabled"), await label()], ["true", "止める"]);
    await becomes("Run");
    eq("止めると、AI の呼び出しが残らない", ai.open, 0);
    eq("止めた Run に印が付き、流している印は消える", [(await stopped.count()) - before, await running.count(), (await page.locator("#ctxName").textContent()).includes("失敗")], [1, 0, false]);
    await page.click('#modeSeg [data-mode="analyze"]');
    eq("止めた Run の Analyze には、途中で止めたことだけを出す", await page.locator("#anBody").innerText(), "途中で止めた Run");
    await page.click('#modeSeg [data-mode="studio"]');
    await page.waitForSelector("#tlBody .playhead");
    const line = () => page.locator("#tlBody .playhead").evaluate((e) => e.offsetLeft);
    const end = await line();
    await page.locator("#tlBody .ruler").click({ position: { x: now.wide - 60, y: 8 } });
    eq("止めた所から先へは、時刻の線が進まない", await line(), end);
    await shot("stopped");

    // キーボードだけで、もう一度流して止める
    await page.waitForTimeout(SWAP);
    ai.left = 1;
    await run.focus();
    await page.keyboard.press("Enter");
    await becomes("止める");
    await page.waitForFunction(() => document.getElementById("btnRun").getAttribute("aria-disabled") === "false");
    await page.waitForTimeout(SWAP);
    await page.keyboard.press("Space");
    await becomes("Run");
    eq("キーボードで流して止められ、フォーカスはボタンに残る", [(await stopped.count()) - before, await page.evaluate(() => document.activeElement.id), ai.open], [2, "btnRun", 0]);

    await page.setViewportSize({ width: 360, height: 740 });
    await page.evaluate(() => { window.__studio.state.browserOpen = false; window.__studio.renderAll(); });
    const small = [await box(), await est(), await page.locator("#tlHeads").evaluate((e) => e.offsetWidth), await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)];
    eq("360 幅: 目安は分だけ、名前の列は 112px、横にはみ出さない", small.slice(1), ["約 75 分", 112, 0]);
    await page.waitForTimeout(SWAP);
    await run.click();
    await becomes("止める");
    eq("360 幅でも、「止める」は同じ場所・同じ大きさ", await box(), small[0]);
    await page.waitForTimeout(SWAP);
    await run.click();
    await becomes("Run");
  } catch (e) {
    check(`操作の途中で止まった: ${String(e.message).split("\n")[0]}`, false);
    if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `stop-${theme}-FAILED.png`) }).catch(() => {});
  }
  check(`コンソールのエラー・警告・失敗した要求が 0（${theme}）`, errs.length === 0, errs.join(" / "));
  await ctx.close();
}

/** 1 日が 3 つあり、まだの仕事が 1 つ残る職場。2 つ目の 1 日は、AI の回数の上限ですぐに止まる。 */
async function placeOfDays(root) {
  const folder = path.join(root, "資料"), o = { provider: fake({ build(d) {
    const mail = d.events[0];
    for (const at of ["09:20", "09:21", "09:22", "09:23"]) {
      d.events.push({ ...mail, time: { ...mail.time, at }, subject: "追加の用件 " + at });
    }
  } }), log: () => {} };
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "手順.md"), `${WORKS.join("\n")}\n返事は当日中にする。\n`);
  const made = await intake(folder, { ...o, base: path.join(root, ".worldsim", "intake"), name: "uketsuke", days: 1 });
  const [a, b] = made.jobs.filter((j) => j.day === null);
  await addDay(made.dir, [a.id], o);
  fs.appendFileSync(path.join(made.dir, "jobs.jsonl"), `${JSON.stringify({ ...b, id: "j20", name: "あとで足す仕事" })}\n`);
  await addDay(made.dir, [b.id], o);
  const day3 = path.join(made.dir, "scenario-3.yaml");
  fs.writeFileSync(day3, fs.readFileSync(day3, "utf8").replace(/^date:.*$/m, 'date: "2026-10-21"'));
  const day2 = path.join(made.dir, "scenario-2.yaml"), text = fs.readFileSync(day2, "utf8");
  if (!/max_llm_calls: *\d+/.test(text)) throw new Error("上限の欄が無い");
  fs.writeFileSync(day2, text.replace(/^date:.*\n/m, "").replace(/max_llm_calls: *\d+/, "max_llm_calls: 1"));
}

async function passDays(theme) {
  console.log(`\n[いくつかの 1 日を、まとめて動かす: ${theme}]`);
  const root6 = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-ui-smoke-days-")), was = { ...process.env };
  await placeOfDays(root6);
  const ai = await serveIntakeAi();
  Object.assign(process.env, ai.env);
  const srv6 = await serveStudio({ port: 0, root: root6 });
  // 同じ職場で、選択の上限と、一部の日だけ動いた状態も確かめる。
  const changePlace = (page, change) => page.route("**/api/intake/uketsuke", async (route) => {
    const response = await route.fetch(), data = await response.json();
    change(data.place);
    await route.fulfill({ response, json: data });
  });
  const { ctx, page, errs, expectedAborts } = await newPage(browser, srv6.url, { theme, width: 1280, height: 800,
    before: (page) => changePlace(page, ({ paper }) => {
      const job = paper.jobs.find((j) => !j.day);
      for (let i = 1; i <= 6; i++) paper.jobs.push({ ...job, id: "j3" + i, name: "用件 " + i });
    }),
  });
  const shot = async (n) => { if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `days-${theme}-${n}.png`), animations: "disabled" }); };
  const key = (k) => page.locator(`[data-k="${k}"]`), main = (t) => page.locator(`[data-k="main"]:has-text("${t}")`), count = (sel) => page.locator(sel).count();
  const bands = async () => (await page.locator("#wFoot .dy .st").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim()), press = async (t) => { await main(t).waitFor(); await page.waitForTimeout(SWAP); await key("main").focus(); await page.keyboard.press("Enter"); };
  const wide = () => page.evaluate(() => document.documentElement.scrollWidth - innerWidth), here = () => page.locator('#wHead [aria-selected="true"]').getAttribute("data-wtab"), done = () => page.waitForFunction(() => document.querySelector('#wHead [data-wtab="list"][aria-selected="true"]') && !window.__studio.state.job && !window.__studio.state.starting, null, { timeout: 60000 });
  const asked = [], YET = "まだ動かしていない";
  page.on("request", (r) => { if (r.method() === "POST" && new URL(r.url()).pathname === "/api/run") { const b = r.postDataJSON(); asked.push([b.days, b.analyze, !!b.add_to]); } });
  try {
    await page.waitForSelector("#wPlace .clip");
    eq("1 日ごとに帯が出て、まだの日だと分かる", [await bands(), await key("d-1").getAttribute("aria-pressed")], [[YET, YET, YET], "true"]);
    const runSlot = async (when) => {
      const primary = page.locator("#wFoot .acts > .btn-primary[data-act=run]:visible");
      const right = await primary.evaluate((e) => {
        const foot = e.closest("#wFoot");
        return foot.getBoundingClientRect().right - parseFloat(getComputedStyle(foot).paddingRight) - e.getBoundingClientRect().right;
      });
      eq(when + "も足の右端に青い Run が 1 つだけある", [await page.locator(".btn-primary:visible").allInnerTexts(), Math.round(right)], [["Run"], 0]);
    };
    eq("道には操作と区別できる名前を出す", (await key("t-run").innerText()).trim(), "1 日の動き");
    const dates = () => page.locator("#wFoot .dy").evaluateAll((days) => days.map((e) => e.querySelector(".dt")?.innerText || ""));
    eq("日付を省いた日も開き、ほかの帯には曜日まで出る", await dates(), ["10/19（月）", "", "10/21（水）"]);
    await runSlot("一覧を開く前");
    await key("jobs").click();
    const rows = page.locator("#drBody [data-job]"), picked = page.locator(".pk .tnum").last();
    await rows.first().waitFor();
    eq("一覧の見出しに残りの数を出す", await page.locator(".pk .tnum").first().innerText(), "入れていない 7");
    await runSlot("一覧を開いて");
    eq("一覧は帯と同じ日付と曜日で、日付のない日は時刻から始まる", await page.locator("#drBody .jd .st > .tnum:first-child").evaluateAll((l) => l.map((e) => e.innerText.split(" ")[0])), ["10/19（月）", "09:00–11:00", "10/21（水）"]);
    const box = await main("Run").boundingBox();
    for (let i = 0; i < 6; i++) {
      await rows.nth(i).click();
      eq("選択数は上限だけ分数にする（" + (i + 1) + " 件）", (await picked.innerText()).trim(), i === 5 ? "選んだ 6 / 6" : "選んだ " + (i + 1));
    }
    eq("上限で次の仕事は選べない", await rows.last().getAttribute("aria-disabled"), "true");
    await runSlot("仕事を選んで");
    eq("仕事を選んでも Run の位置と大きさは同じ", await main("Run").boundingBox(), box);
    await page.unroute("**/api/intake/uketsuke");
    await page.reload();
    await page.waitForSelector("#wPlace .clip");
    eq("入口には入れていない仕事の数だけ出す", await key("jobs").textContent(), "入れていない仕事 1");
    const mailOf = () => page.locator("#wPlace .lane > .clip").first().innerText(), m1 = await mailOf();
    await key("d-3").focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction((m) => document.querySelector("#wPlace .lane > .clip").innerText !== m, m1);
    eq("帯を押すと、その 1 日に替わる", [await key("d-3").getAttribute("aria-pressed"), await key("d-1").getAttribute("aria-pressed")], ["true", "false"]);
    await shot("place");

    // ---------- まとめて動かす → 止まる → 続けて探す → 止める → もう一度 → 一覧 ----------
    ai.allow.other = 0; ai.allow.judge = 0;
    await press("Run");
    await page.waitForFunction(() => document.querySelectorAll("#wFoot .dy.is-live").length === 3 && document.querySelector('#wHead [data-wtab="run"][aria-selected="true"]'), null, { timeout: 60000 });
    eq("Run を 1 回押すと、3 つの 1 日がまとめて動き出し、続けて課題を探すまでを頼む", [asked, await here(), await count("[data-k=jobs]")], [[[[1, 2, 3], true, false]], "run", 0]);
    await page.waitForSelector("#tlBody .unsent");
    const upcoming = await page.evaluate(() => {
      const rects = (s) => [...document.querySelectorAll(s)].map((e) => e.getBoundingClientRect());
      const [env, ...people] = rects("#tlBody .lane"), heads = rects("#tlHeads .th"), labels = rects("#tlBody .unsent");
      return [
        [...document.querySelectorAll("#tlBody .unsent")].map((e) => [e.querySelector("b").textContent, e.textContent.includes("これから"), e.querySelector(".nm").textContent]),
        new Set(labels.map((r) => r.top)).size >= 3,
        labels.every((r) => r.top >= env.top && r.bottom <= env.bottom && people.every((p) => r.bottom <= p.top)),
        people.length > 0 && [env, ...people].every((r, i) => r.top === heads[i].top && r.bottom === heads[i].bottom),
      ];
    });
    const times = ["09:20", "09:21", "09:22", "09:23"];
    eq("これから届く連絡は名前と時刻があり、3 段以上でも人の行に重ならず、見出しと揃う", [upcoming[0].slice(-4), ...upcoming.slice(1)], [times.map((t) => [t, true, "追加の用件 " + t]), true, true, true]);
    await shot("running");
    delete ai.allow.other; ai.release(); ai.allow.judge = 0;
    await page.waitForSelector("#wFoot .acts .prog:not(.build)", { timeout: 60000 });
    for (let i = 0; i < 300 && !ai.waiting(); i++) await page.waitForTimeout(100);
    const after = await bands();
    check("上限で止まった 1 日だけに、止まった時刻が出る", after.length === 3 && after[0] === "終わった" && /^\d\d:\d\d で止まった/.test(after[1]) && after[2] === "終わった", JSON.stringify(after));
    check("道にも、何日のうち何日が止まったかが出る", (await key("t-run").innerText()).includes("1 / 3"), await key("t-run").innerText());
    eq("動き終わると、続けて課題を探し、進みと「止める」が出る", [(await page.locator("#wFoot .acts").innerText()).includes("つまずきを探している"), await count("#wFoot .acts .prog:not(.build)"), await main("止める").count()], [true, 1, 1]);
    await shot("finding");
    await press("止める");
    await main("つまずきを探す").waitFor({ timeout: 60000 });
    eq("探すのを止めると、AI の呼び出しが残らず、もう一度探せる", [ai.waiting(), await here(), await bands()], [0, "run", after]);
    await key("d-2").click();
    await page.waitForSelector("#tlBody .unsent");
    check("帯を押すと、その 1 日の時間の軸に替わり、止まった理由が出る", (await page.locator("#tlBody .unsent").first().innerText()).includes("上限 AI 1 回"), await page.locator("#tlBody .unsent").first().innerText());
    await shot("cut");
    await changePlace(page, ({ days }) => days.push({ ...days[0], name: "次の用件" }));
    await page.reload();
    await page.waitForSelector("#wFoot .dy.is-before");
    await page.waitForSelector("#wFoot [data-act=find]");
    await runSlot("動かしていない日が残っていて");
    eq("課題を探すは灰色で Run と並ぶ", await page.locator("#wFoot .acts > .btn[data-act=find]").innerText(), "つまずきを探す");
    await page.unroute("**/api/intake/uketsuke");
    await page.reload();
    await main("つまずきを探す").waitFor();
    ai.release();
    await press("つまずきを探す");
    await done();
    eq("見つけ終えると一覧が開き、青いボタンは残らない", [await here(), await count('#wFoot [data-k="main"]')], ["list", 0]);
    eq("違う 1 日を 1 回ずつ動かした数は「日」で言う", await page.locator("#ctxName .ctx-n").innerText(), "（3 日）");
    await shot("list");

    // ---------- 残りの仕事を選んで 1 日を足す → その日だけ動かす → 一覧 ----------
    await key("jobs").focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("#drBody .j-row[data-job]");
    eq("まだの仕事と、1 日に入れた仕事が分かれて並ぶ", [await page.locator("#drBody .j-row[data-job] .nm").allInnerTexts(), await count("#drBody .jd")], [["あとで足す仕事"], 3]);
    await page.locator("#drBody .j-row[data-job]").focus();
    await page.keyboard.press("Enter");
    eq("選んだ数と送る先を一覧の見出しに出す", [await picked.innerText(), await page.locator(".pk [data-act=addday]").innerText()], ["選んだ 1", "fake に送って 1 日を足す"]);
    await shot("jobs");
    ai.allow.build = 0;
    await key("add").focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("#wFoot .is-making");
    eq("足している間は、その 1 日が帯に並び、一覧はそのまま見られる", [(await page.locator("#wFoot .is-making").innerText()).trim(), await here()], ["1 日を足している", "list"]);
    await shot("adding");
    ai.release();
    await page.waitForFunction(() => !document.querySelector("#wFoot .is-making") && document.querySelector('[data-k="main"][data-act="run"][aria-disabled="false"]'), null, { timeout: 60000 });
    await runSlot("1 日を足した後");
    eq("入れていない仕事がなくなると入口は消える", await key("jobs").count(), 0);
    asked.length = 0;
    await press("Run");
    await page.waitForFunction(() => document.querySelector('[data-k="main"][data-act="stop"]'), null, { timeout: 60000 });
    await done();
    eq("足した日だけを前の Run に足して動かし、一覧は 1 つにまとまる", [asked, await count("#listRuns .item")], [[[[4], true, true]], 1]);
    await shot("list-4");
    await page.setViewportSize({ width: 360, height: 740 });
    await page.evaluate(() => { window.__studio.state.browserOpen = false; window.__studio.state.open.analyze = false; window.__studio.renderAll(); });
    const slim = [await wide()];
    for (const t of ["run", "place"]) { await key("t-" + t).click(); slim.push(await wide()); await shot("narrow-" + t); }
    eq("360 幅でも、1 日が 4 つある職場の面が横にはみ出さない", slim, [0, 0, 0]);
    await page.setViewportSize({ width: 1280, height: 800 });

    // ---------- 直した 1 日 ----------
    await key("d-3").click();
    await page.waitForSelector("#wFix select");
    await page.locator("#wFix select").first().selectOption({ index: 0 });
    await page.waitForFunction((t) => [...document.querySelectorAll("#wFoot .dy .st")].filter((e) => e.textContent.trim() === t).length === 1, YET);
    const fixed = await bands();
    eq("直した 1 日だけが、まだ動かしていない日に戻る", [fixed[0], fixed[2], fixed[3]], ["終わった", YET, "終わった"]);
    asked.length = 0; ai.allow.other = 0;
    await press("Run");
    await page.waitForSelector("#wFoot .dy.is-live", { timeout: 60000 });
    eq("直した後は、前の Run に混ぜずに、全部の日を新しい Run にする", asked, [[[1, 2, 3, 4], true, false]]);
    await page.waitForFunction(() => window.__studio.state.main === "run");
    await press("止める");
    await main("Run").waitFor({ timeout: 60000 });
    check("人が止めた後は、続けて課題を探さず、もう一度動かせる", (await bands()).some((t) => t.includes("止めた")) && (await count("#wFoot .acts .prog")) === 0, JSON.stringify(await bands()));
    ai.release();
    await shot("halted");

    // ---------- 探している途中で開き直す ----------
    ai.allow.judge = 0;
    await press("Run");
    await page.waitForFunction(() => { const j = window.__studio.state.job; return j && j.kind === "analyze" && window.__studio.state.runId === j.run_id; }, null, { timeout: 60000 });
    for (let i = 0; i < 300 && !ai.waiting(); i++) await page.waitForTimeout(100);
    const finding = await page.evaluate(() => window.__studio.state.runId);
    // 再読み込みの開始時に、旧ページの試行 1 だけを対象にする。同じ URL でも新しい要求は別物。
    const trialUrl = new URL(`/api/run/${encodeURIComponent(finding)}/trial/1`, page.url()).href;
    const trial = (await page.requests()).findLast((r) => r.method() === "GET" && r.url() === trialUrl && r.frame() === page.mainFrame());
    const onReload = (r) => {
      if (trial && r.isNavigationRequest() && r.frame() === page.mainFrame()) expectedAborts.add(trial);
    };
    page.on("request", onReload);
    try {
      await page.reload();
    } finally {
      page.off("request", onReload);
      expectedAborts.delete(trial);
    }
    await page.waitForSelector("#wFoot .dy");
    await page.waitForTimeout(400);
    eq("探している途中で開き直しても、前の一覧ではなくその Run に戻り、止められる", [await page.evaluate(() => window.__studio.state.runId), await here(), (await page.locator("#wFoot .acts").innerText()).includes("つまずきを探している"), await main("止める").count()], [finding, "run", true, 1]);
    await shot("reopened");
    ai.release();
    await done();
    eq("開き直した後も、見つけ終えるとその Run の一覧が開く", [await page.evaluate(() => window.__studio.state.runId), await here()], [finding, "list"]);

    // ---------- 道の行がある Run の返事を待つ間 ----------
    const top = () => page.evaluate(() => ["#wHead .path", "#anBody .fr-row.is", "#anBody .fr-row.is .nm", "#anBody .seg"].map((s) => document.querySelector(s)?.getBoundingClientRect().top ?? null)), hold = {}, gate = new Promise((r) => { hold.open = r; });
    const at = new URL(page.url()); at.searchParams.set("run", finding); at.searchParams.set("mode", "analyze");
    await page.route(`**/api/run/${finding}`, async (route) => { await gate; await route.continue(); });
    await page.goto(at.toString());
    await page.waitForSelector("#wHead .path");
    const early = [await top(), await page.locator("[role=status]:visible").allInnerTexts(), await page.locator("#wHead [role=status]").isVisible(), await key("t-list").getAttribute("aria-label")];
    await shot("wait");
    hold.open();
    await page.waitForSelector("#anBody [data-is]");
    const late = await top();
    eq("待つ間も道の行と課題の数があり、「読み込み中…」はその右。中身が来ても位置は動かない", [early[1], early[2], early[3], early[0].every((y, i) => late[i] === null || Math.abs(y - late[i]) <= 3)], [["読み込み中…"], true, await key("t-list").getAttribute("aria-label"), true]);
  } catch (e) {
    const now = await page.evaluate(() => [document.getElementById("ctxName").innerText, document.getElementById("wFoot").innerText]).catch(() => []);
    check(`操作の途中で止まった: ${String(e.message).split("\n")[0]}`, false, now.join(" / "));
    if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `days-${theme}-FAILED.png`) }).catch(() => {});
  }
  check(`コンソールのエラー・警告・失敗した要求が 0（${theme}）`, errs.length === 0, errs.join(" / "));
  await ctx.close();
  await srv6.close();
  await ai.close();
  process.env = was;
  await fs.promises.rm(root6, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

async function passIntake(theme) {
  console.log(`\n[資料から職場を作る: ${theme}]`);
  const root5 = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-ui-smoke-intake-")), sample = path.join(ROOT, "examples/meeting-room");
  const ai = await serveIntakeAi(), was = { ...process.env };
  Object.assign(process.env, ai.env);
  const srv5 = await serveStudio({ port: 0, root: root5 });
  const { ctx, page, errs } = await newPage(browser, srv5.url, { theme, width: 1280, height: 800 });
  const shot = async (n) => { if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `intake-${theme}-${n}.png`), animations: "disabled" }); };
  const text = (sel) => page.locator(sel).first().innerText(), count = (sel) => page.locator(sel).count(), key = (k) => page.locator(`[data-k="${k}"]`);
  const focused = () => page.evaluate(() => document.activeElement.dataset.k ?? document.activeElement.id);
  const made = (name, body = "x") => ({ name, mimeType: "application/octet-stream", buffer: Buffer.from(body) });
  const samples = fs.readdirSync(sample).map((f) => made(f, fs.readFileSync(path.join(sample, f))));
  const rows = (n) => page.waitForFunction((n) => document.querySelectorAll("#wSrc .s-row").length === n, n);
  const wide = () => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  try {
    // ---------- 入れる ----------
    page.on("filechooser", () => {}); // ファイルを選ぶ窓を、押す前から受け止めておく
    await page.waitForSelector(".put.big");
    eq("何も無いときは、入れる所だけを出し、Run は押せない", [await count("#wFoot:not([hidden])"), await count("#btnNew:not([hidden])"), await page.locator("#btnRun").isDisabled()], [0, 0, true]);
    await key("pf").focus();
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.keyboard.press("Enter")]);
    await chooser.setFiles([...samples, made("打ち合わせ.m4a")]);
    await rows(5);
    check("入れると、件数・字数・送り先が出る", /^4 件 · [\d,]+ 字/.test(await text("#wFoot .g")) && (await text('[data-k="main"]')) === "Claude に送って読み取る", await text("#wFoot"));
    check("読めない物は、理由と一緒に一番上に出る", (await page.locator("#wSrc .s-row").first().getAttribute("class")).includes("bad") && (await text("#wSrc .s-row .why")).length > 0);
    await key("bad").click();
    eq("読めない物だけに絞れる", await count("#wSrc .s-row"), 1);
    const [fix] = await Promise.all([page.waitForEvent("filechooser"), page.locator("[data-fixsrc]").click()]);
    await fix.setFiles([made("打ち合わせ.txt", "次の会議は水曜です。\n")]);
    await page.waitForFunction(() => document.querySelectorAll("#wSrc .s-row").length === 5 && !document.querySelector("#wSrc .bad"));
    check("直した物を入れると、読めなかった物と入れ替わる", true);
    await page.locator('[data-del="打ち合わせ.txt"]').click();
    await rows(4);
    await page.evaluate(() => {
      const d = new DataTransfer();
      for (const f of [new File(["落とした。\n"], "落とした物.md"), new File(["x"], ".hidden")]) d.items.add(f);
      for (const t of ["dragover", "drop"]) document.body.dispatchEvent(new DragEvent(t, { dataTransfer: d, bubbles: true, cancelable: true }));
    });
    await rows(5);
    check("画面のどこに落としても入り、点で始まる物は数えない", (await text("#wSrc")).includes("落とした物.md"));
    await page.locator('[data-del="落とした物.md"]').click();
    await rows(4);
    eq("始めるまで、AI へは 1 回も送らない", ai.steps.length, 0);
    await shot("add");

    // ---------- 読む・止める・続きから ----------
    ai.allow.read = 2;
    const road = () => page.locator("#wHead .path [data-wtab]").evaluateAll((l) => l.map((e) => (e.disabled ? "-" : "") + e.dataset.wtab + (e.getAttribute("aria-selected") === "true" ? "*" : "")).join(" "));
    eq("道は 5 つで、まだ行けない所は押せない", await road(), "src* -say -place -run -list");
    await key("main").focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelectorAll("#wBelt .tile.done").length === 2);
    eq("読んでいる間は、進みと言えることが増え、フォーカスは「止める」にある", [await text("#wFoot .g"), (await count("#wSays .y-row")) > 0, await focused(), await text('[data-k="main"]')], ["読み取り 2 / 4", true, "main", "止める"]);
    eq("読んでいる間は、一覧に進みが付き、入れる所を出さない", [await count("#listWorlds .item .bar"), await count(".put")], [1, 0]);
    await shot("reading");
    await page.waitForTimeout(SWAP);
    await page.keyboard.press("Enter");
    const MORE = "続きから読み取る", main = (t) => page.locator(`[data-k="main"]:has-text("${t}")`);
    await main(MORE).waitFor();
    eq("止めると、AI の呼び出しが残らず、続きから始められる", [ai.waiting(), await text("#wFoot .g")], [0, "読み取り 2 / 4"]);
    eq("止めた後のフォーカスは「続きから読み取る」にある", await focused(), "main");
    await page.reload();
    await page.waitForSelector("#wBelt .tile.done");
    eq("開き直しても、続きが分かる", [await count("#wBelt .tile.done"), await text("#wFoot .g"), await text('[data-k="main"]')], [2, "読み取り 2 / 4", MORE]);
    await shot("stopped");
    ai.release();
    ai.allow.build = 0;
    await main(MORE).click();
    await page.waitForSelector("#wFoot .prog.build");
    eq("読み終えた資料は、送り直さない（止めた 2 件だけを送り直す）", ai.steps.filter((s) => s === "read").length, 6);
    ai.release();

    // ---------- 職場 ----------
    await page.waitForSelector("#wPlace .clip");
    await main("Run").waitFor();
    const band = () => text("#wFoot .dy .st");
    eq("足に 1 日の帯と Run が出て、右上の Run と重ならない", [await count("#wFoot .dy"), await count("#wFoot .dy .mt"), await band(), await page.locator("#btnRun").isVisible()], [1, 2, "まだ動かしていない", false]);
    eq("職場に、人・連絡・送った人からの線・不明が出る", [await count("#wPlace .lane"), await count("#wPlace .lane > .clip"), await count("#wPlace .flow path"), await count("#wUnk .y-row")], [4, 2, 2, 1]);
    eq("人の行に、資料の中の名前が並ぶ", await page.locator("#wPlace button.th .nm").evaluateAll((l) => l.map((e) => [e.firstChild.textContent, e.querySelector(".was").textContent])), [["石田", "三浦"], ["青木", "早川"], ["上野", "沢田"], ["江口", "岡"]]);
    await key("h-ishida").click();
    eq("人を開いた引き出しにも、同じに並ぶ", [await text("#drTitle .tt"), await count('#drTitle .was [aria-label="元の名前"]')], ["石田三浦（管理係）", 1]);
    await page.keyboard.press("Escape");
    eq("時刻の無い仕事は、時刻の軸の上に置かない", await page.evaluate(() => { const lane = document.querySelector("#wPlace .lane").getBoundingClientRect(); return [...document.querySelectorAll("#wPlace .p-jobs .clip")].filter((c) => c.getBoundingClientRect().right > lane.left + 1).length; }), 0);
    const chips = async () => Object.fromEntries(await page.locator("#wHead [data-mark]").evaluateAll((l) => l.map((e) => [e.dataset.mark, Number(e.textContent.replace(/\D/g, ""))])));
    const marks = await chips();
    check("事実・推測・不明の数が、上に出る", marks.f > 0 && marks.g > 0 && marks.u === 1 && marks.p === undefined, JSON.stringify(marks));
    await page.locator("#wPlace .lane > .clip").first().focus();
    const at = await focused();
    await page.keyboard.press("Enter");
    await page.waitForSelector("#drBody .qt .ln.on mark");
    const raw = samples.map((s) => s.buffer.toString("utf8")).join("\n").replace(/\r/g, "");
    await page.waitForFunction(() => document.querySelectorAll("#drBody .qt .ln:not(.on)").length > 0);
    const quotes = await page.locator("#drBody .qt mark").allTextContents();
    check("押すと、元の文が、資料のままの言葉で出る", quotes.length > 0 && quotes.every((q) => raw.includes(q)), JSON.stringify(quotes));
    await shot("place");
    await page.keyboard.press("Escape");
    eq("Esc で閉じると、開いた所へフォーカスが戻る", [await count("#app.drawer-open"), await focused()], [0, at]);

    // ---------- 直す ----------
    await key("t-say").click();
    await page.locator('#wSays .y-row:has([aria-label="推測"])').first().click();
    const mine = "申し込みは 2 日前まで";
    await page.locator("#drBody form.txt input").fill(mine);
    await page.locator("#drBody form.txt button").click();
    await page.waitForFunction((t) => [...document.querySelectorAll("#wSays .y-row .tx")].some((e) => e.textContent === t), mine);
    eq("推測を書き直すと、「確かめた」になる", await count(`#wSays .y-row:has(.tx:text-is("${mine}")) [aria-label="確かめた"]`), 1);
    await page.keyboard.press("Escape");
    await key("t-place").click();
    const time = page.locator("#wFix select").first(), old = await time.inputValue(), left = () => page.locator('#wPlace .lane > .clip:has-text("明日の部屋")').evaluate((e) => e.offsetLeft), x0 = await left();
    await time.selectOption({ index: 0 });
    await page.waitForSelector('#wFix .fix:first-child [aria-label="確かめた"]');
    const now = await time.inputValue();
    check("時刻を直すと、図の連絡が動く", now !== old && (await left()) < x0, `${old} → ${now}`);
    await page.locator("#wFix [data-ok]").nth(1).click();
    await page.waitForFunction(() => document.querySelectorAll('#wFix [data-ok][aria-pressed="true"]').length === 2);
    check("合っていると言った物も、「確かめた」に数える", (await chips()).p >= 2);
    eq("人が直した職場には、上書きになる「送って読み取る」と入れる所を出さない", [await count('#wFoot [data-act="start"]'), await count(".put")], [0, 0]);
    await key("t-src").click();
    eq("資料の面へ戻っても、同じ", [await count('#wFoot [data-act="start"]'), await count(".put")], [0, 0]);
    await key("t-place").click();
    await shot("fixed");
    await page.setViewportSize({ width: 360, height: 740 });
    await page.evaluate(() => { window.__studio.state.browserOpen = false; window.__studio.renderAll(); });
    const narrow = [];
    for (const t of ["src", "say", "place"]) {
      await key("t-" + t).click();
      narrow.push(await wide());
    }
    eq("360 幅でも、どの面も横にはみ出さない", narrow, [0, 0, 0]);
    eq("360 幅でも、元の名前が切れずに見える", await page.evaluate(() => [...document.querySelectorAll("#wPlace .was")].filter((e) => { const r = e.getBoundingClientRect(), b = e.closest(".nm").getBoundingClientRect(); return !r.width || e.scrollWidth > e.clientWidth || r.right > b.right + 1 || r.bottom > b.bottom + 1; }).length), 0);
    check("360 幅でも、職場の時刻の軸が見える", await page.evaluate(() => { const r = document.querySelector("#wPlace .lane .ax").getBoundingClientRect(); return innerWidth - r.left > 150; }));
    await shot("narrow");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(() => { window.__studio.state.browserOpen = true; window.__studio.renderAll(); });

    // ---------- 動かす → 止める → もう一度 → 途中で止まる → 課題 ----------
    ai.allow.other = 0;
    await page.waitForTimeout(SWAP);
    await main("Run").focus();
    await page.keyboard.press("Enter");
    await main("止める").waitFor();
    for (let i = 0; i < 300 && !ai.waiting(); i++) await page.waitForTimeout(100);
    eq("直した職場を、そのまま動かせる", ai.waiting() > 0, true);
    await page.waitForSelector('#wHead [data-wtab="run"][aria-selected="true"]', { timeout: 60000 });
    await page.waitForSelector("#wFoot .dy.is-live");
    eq("動き出すと、道が「1 日の動き」へ進み、足は「止める」のまま", [await road(), await focused()], ["src say place run* -list", "main"]);
    await shot("live");
    await page.reload();
    await page.waitForSelector("#wFoot .dy.is-live");
    eq("動いている間に開き直しても、その Run に戻り、止められる", [await road(), await text('[data-k="main"]')], ["src say place run* -list", "止める"]);
    await key("main").focus();
    await page.waitForTimeout(SWAP);
    await page.keyboard.press("Enter");
    await main("Run").waitFor({ timeout: 60000 });
    eq("止めると、AI の呼び出しが残らず、止めた 1 日が出る", [ai.waiting(), /止めた/.test(await band()), await count("#wFoot .dy.is-stopped")], [0, true, 1]);
    await shot("halted");
    ai.release();
    ai.allow.judge = 0;
    await page.waitForTimeout(SWAP);
    await main("Run").click();
    await page.waitForSelector("#wFoot .acts .prog", { timeout: 60000 });
    for (let i = 0; i < 300 && !ai.waiting(); i++) await page.waitForTimeout(100);
    await page.waitForTimeout(SWAP);
    await main("止める").click();
    await main("つまずきを探す").waitFor({ timeout: 60000 });
    await page.waitForSelector("#tlBody .clip");
    eq("最後まで動くと、帯が伸び切り、連絡が全部届いた形になる", [await band(), await count("#wFoot .dy .mt.in"), await count("#tlBody .gone")], ["終わった", 2, 0]);
    // 上限で止まった 1 日。記録の終わり方だけを、上限で止まった形にする
    const runs5 = path.join(root5, "runs"), last5 = fs.readdirSync(runs5, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort().at(-1), t5 = path.join(runs5, last5, "trial-01");
    const [meta5, mets5] = ["run_meta.json", "metrics.json"].map((f) => ({ file: path.join(t5, f), was: fs.readFileSync(path.join(t5, f), "utf8") })), half = (9 * 60 + 10) * 60000; // 直した連絡は 9:10 より前、もう 1 つは 9:20
    fs.writeFileSync(meta5.file, JSON.stringify({ ...JSON.parse(meta5.was), stop_reason: "limit:max_llm_calls", virtual_end_ms: half, llm_calls: 600 }));
    fs.writeFileSync(mets5.file, JSON.stringify({ ...JSON.parse(mets5.was), cut: { until: "09:10", people: [], missed: [{ id: "m1", at: "09:20", kind: "mail", to: ["ishida"], subject: "会議室の予約" }] } }));
    await page.goto(`${srv5.url}&run=${last5}&theme=${theme}`);
    await page.waitForSelector("#wFoot .dy.is-cut");
    eq("途中で止まった 1 日は、時刻と、届いていない連絡の数を帯に出す", (await band()).replace(/\s+/g, " "), "09:10 で止まった 届いていない 1");
    eq("届いていない連絡の印は、帯の本来の時刻に残る", [await count("#wFoot .dy .mt.in"), await count("#wFoot .dy .mt.no")], [1, 1]);
    check("道の「1 日の動き」にも、どこで止まったかが出る", (await key("t-run").innerText()).includes("09:10 まで"), await key("t-run").innerText());
    const after = await page.locator("#tlBody .unsent").allInnerTexts();
    check("時間の軸の、止まった先に、理由と届いていない連絡が並ぶ", after.length === 2 && after[0].trim() === "上限 AI 600 回" && after[1].includes("09:20") && after[1].includes("届いていない"), JSON.stringify(after));
    await shot("cut");
    for (const f of [meta5, mets5]) fs.writeFileSync(f.file, f.was);
    ai.allow.judge = 0;
    await main("つまずきを探す").focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("#wFoot .acts .prog");
    ai.release();
    await page.waitForSelector("#anBody [data-is]", { timeout: 60000 });
    await page.waitForFunction(() => !document.querySelector("#wFoot .prog"));
    eq("見つけ終えると、続けて課題の一覧が開く", [await road(), (await count("#anBody .fr-row.is")) > 0], ["src say place run list*", true]);
    check("道の課題の数が、一覧の数と合う", (await key("t-list").getAttribute("aria-label")) === `つまずき ${await count("#anBody .fr-row.is")}`, await key("t-list").getAttribute("aria-label"));
    const kinds = await page.locator("#anBody .fr-row.is .or").evaluateAll((l) => l.map((e) => e.getAttribute("aria-label")));
    check("課題に、資料に書いてあった物と、動かして分かった物の印が付く", kinds.length === (await count("#anBody .fr-row.is")) && kinds.some((k) => k === "資料に" || k === "両方"), JSON.stringify(kinds));
    await page.locator('#anBody .fr-row.is:has([aria-label="資料に"], [aria-label="両方"])').first().click();
    const told = await page.locator("#drBody .pane.src mark").allTextContents();
    check("課題を開くと、資料の元の文が出る", told.length > 0 && told.every((q) => raw.includes(q)), JSON.stringify(told));
    await shot("issues");
    await page.setViewportSize({ width: 360, height: 740 });
    await page.evaluate(() => { window.__studio.state.browserOpen = false; window.__studio.state.open.analyze = false; window.__studio.renderAll(); });
    const slim = [await wide()];
    await shot("issues-narrow");
    await key("t-run").click();
    slim.push(await wide());
    await shot("run-narrow");
    eq("360 幅でも、Run と課題の面が横にはみ出さない", slim, [0, 0]);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(() => { window.__studio.state.browserOpen = true; window.__studio.renderAll(); });
    await key("t-place").click();
    await page.waitForSelector("#wPlace .clip");
    eq("道から、直した職場へ戻れる", await time.inputValue(), now);
    eq("資料から作った職場は、台本ではなく claude で動かす", await text('[data-k="llm"]'), "claude");

    // ---------- 失敗 ----------
    await page.click("#btnNew");
    await page.waitForSelector(".put.big");
    await page.setInputFiles('[data-pick="files"]', [made("お知らせ.md", "食堂は水曜が休みです。\n")]);
    await rows(1);
    await page.waitForFunction(() => document.querySelector('[data-k="main"]').getAttribute("aria-disabled") === "false");
    await key("main").click();
    await page.waitForSelector("#wLack h1");
    eq("仕事が読み取れないときは、そう出し、資料を足せる", [await text("#wLack h1"), await count("#wBody .put")], ["仕事が 1 つも読み取れない", 1]);
    await shot("lack");
    await page.setInputFiles('[data-pick="files"]', samples);
    await rows(5);
    process.env.WORLDSIM_ANTHROPIC_BASE_URL = "http://127.0.0.1:1";
    await key("main").click();
    await page.waitForSelector("#wFoot .err", { timeout: 120000 });
    eq("AI に届かないときは、理由と「続きから読み取る」を出す", [(await text("#wFoot .err")).trim().length > 0, await text('[data-k="main"]')], [true, MORE]);
    await shot("failed");
    process.env.WORLDSIM_ANTHROPIC_BASE_URL = ai.env.WORLDSIM_ANTHROPIC_BASE_URL;
    await page.waitForTimeout(SWAP);
    await key("main").click();
    await page.waitForSelector("#wPlace .clip");
    check("届くようになれば、続きから最後まで行ける", true);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`${srv5.url}&theme=${theme}`);
    await page.waitForSelector("#wPlace .clip");
    eq("動きを減らす設定では、動かない", await page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running" && a.effect.getTiming().duration > 1).length), 0);
  } catch (e) {
    const now = await page.evaluate(() => [document.getElementById("ctxName").innerText, document.getElementById("wFoot").innerText, document.getElementById("wBody").dataset.view]).catch(() => []);
    check(`操作の途中で止まった: ${String(e.message).split("\n")[0]}`, false, now.join(" / "));
    if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `intake-${theme}-FAILED.png`) }).catch(() => {});
  }
  check(`コンソールのエラー・警告・失敗した要求が 0（${theme}）`, errs.length === 0, errs.join(" / "));
  await ctx.close();
  await srv5.close();
  await ai.close();
  for (const k of Object.keys(ai.env)) {
    if (was[k] === undefined) delete process.env[k];
    else process.env[k] = was[k];
  }
  fs.rmSync(root5, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}

async function passOrigins(theme) {
  console.log(`\n[課題の出どころ: ${theme}]`);
  // 課題の見本に、資料から作った職場の Run だけにある欄を足す。guess は、前の版の文字だけの形も混ぜる
  const said = (n, quote) => ({ doc: `資料 ${n}.md`, at: `${n} 行目`, quote }), [a, b, c] = VIEW.issues, told = { refs: [], trials: [], evidence: { type: "source", ...said(3, "表を 2 度書いている。") }, size: { of: "blocked", value: 0, unit: "trials" }, cluster: undefined, actor: null, work: null };
  const issues = [
    { ...a, seen: "both", evidence: { ...a.evidence, outputs: a.evidence.outputs.map((o, i) => ({ ...o, min: [21, 0.4, null][i] ?? null })) }, paper: [said(1, "同じ内容を書き写す。"), said(2, "書いたら送る。")], guess: [{ text: "9:20 の連絡", path: "events[0]" }] },
    { ...b, seen: "run", guess: ["10:40 の連絡"] },
    { ...c, seen: "run" },
    { ...a, ...told, id: "p1", title: "表を 2 度書いている", seen: "paper", paper: [said(3, "表を 2 度書いている。")], asks: [], guess: [{ text: "元の文だけからは言えない読み取り" }] },
    { ...a, ...told, id: "p2", title: "よそでは、紙で回している", seen: "elsewhere", size: { of: "told", value: 90, unit: "min" }, paper: [said(4, "紙で回している。")], guess: undefined, asks: [{ to: a.asks[0].to, text: "ここでも起きますか。" }] },
    ...[5, 6].map((n) => ({ ...a, ...told, id: `p${n}`, title: `畳んでおく物 ${n}`, seen: "paper", folded: true, paper: [said(n, "後で見る。")], guess: undefined, asks: [] })),
  ];
  const before = (page) => page.route("**/api/run/fx-issues", async (route) => {
    const res = await route.fetch(), json = await res.json();
    json.analysis.issues.issues = issues;
    await route.fulfill({ response: res, json });
  });
  const { ctx, page, errs } = await newPage(browser, srv3.url, { theme, run: "fx-issues", width: 1280, height: 800, before });
  const shot = async (n) => { if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `origins-${theme}-${n}.png`), animations: "disabled" }); };
  const ids = () => page.locator("#anBody .fr-row.is").evaluateAll((l) => l.map((e) => e.dataset.is)), count = (sel) => page.locator(sel).count();
  const tabs = () => page.locator("#drTabs button:visible").allTextContents(), quotes = () => page.locator("#drBody .pane.src mark").allTextContents();
  const row = (id) => page.locator(`#anBody .fr-row[data-is="${id}"]`);
  try {
    await page.waitForSelector("#anBody [data-is]");
    const open = issues.filter((x) => !x.folded).map((x) => x.id), all = issues.map((x) => x.id);
    eq("記録の順のまま並び、畳む物は 1 行にまとまる", [await ids(), await page.locator('[data-act="more"]').innerText()], [open, "+2"]);
    eq("行に、どこで見つけたかの印が付く", await page.locator("#anBody .fr-row.is .or").evaluateAll((l) => l.map((e) => e.getAttribute("aria-label"))), ["両方", "動かして", "動かして", "資料に", "よそで"]);
    eq("推測の上に立っている課題だけ、題の後ろに印が付く", await page.locator('#anBody .fr-row.is:has(.nm [aria-label="推測"])').evaluateAll((l) => l.map((e) => e.dataset.is)), issues.filter((x) => x.guess).map((x) => x.id));
    eq("動かしていない課題には、起きた回数を出さない", [await row("p1").locator(".vl").innerText(), await row("p1").getByRole("img", { name: /失う分|で発生/ }).count()], ["", 0]);
    eq("資料に書いてあった時間には、資料の印が付く", [await row("p2").locator(".vl .sz").innerText(), await row("p2").locator(".vl use").getAttribute("href")], ["かかる 1 時間 30 分", "#i-doc"]);
    await shot("list");
    await page.locator('[data-act="more"]').focus();
    await page.keyboard.press("Enter");
    eq("キーボードで、畳んだ物を開いて閉じられる", [await ids(), await page.evaluate(() => document.activeElement.dataset.act)], [all, "more"]);
    await page.keyboard.press("Enter");
    eq("閉じると、元に戻る", await ids(), open);
    for (const s of ["run", "both", "paper", "elsewhere"]) {
      await page.click(`#anBody [data-seen="${s}"]`);
      eq(`出どころで絞る（${s}）。畳んだ物も並ぶ`, await ids(), issues.filter((x) => x.seen === s).map((x) => x.id));
    }
    await page.click('#anBody [data-seen="all"]');
    await row(a.id).click();
    eq("両方の課題は、根拠の絵と元の文が並ぶ", [(await count("#fig > *")) > 0, await quotes(), (await tabs())[0]], [true, issues[0].paper.map((q) => q.quote), "根拠"]);
    eq("書き写しの時間は、1 分に満たない・測れていない物には出さない", await page.locator("#fig .hop").allInnerTexts(), a.evidence.outputs.map((_, i) => (i ? "" : "写す 21 分")));
    eq("上に立っている推測が、聞くことと並ぶ", await page.locator('#drBody .next .ask-row:has([aria-label="推測"])').allInnerTexts(), ["9:20 の連絡"]);
    await shot("both");
    await row(b.id).click();
    eq("前の版の、文字だけの推測も出る。元の文の無い課題には、その面を出さない", [await page.locator('#drBody .next .ask-row:has([aria-label="推測"])').allInnerTexts(), await count("#drBody .pane.src")], [["10:40 の連絡"], 0]);
    await row("p1").click();
    eq("資料だけの課題は、元の文だけを出す", [await quotes(), await tabs(), await count("#fig"), await page.locator("#btnJump").isVisible()], [["表を 2 度書いている。"], ["元の文"], 0, false]);
    await row("p2").click();
    eq("よそで見つけた課題の元の文に、よその印が付く", await count('#drBody .qt [aria-label="よそ"]'), 1);
    await page.setViewportSize({ width: 360, height: 740 });
    await page.evaluate(() => { window.__studio.state.browserOpen = false; window.__studio.renderAll(); });
    await row(a.id).click();
    const shown = () => page.locator("#drBody > .pane:visible").evaluateAll((l) => l.map((e) => e.className.replace("pane ", ""))), seen = [];
    for (const t of await tabs()) if (["根拠", "元の文", "聞くこと"].includes(t)) {
      await page.locator("#drTabs button", { hasText: t }).click();
      seen.push([t, ...(await shown())]);
    }
    eq("360 幅では、根拠・元の文・聞くことを 1 つずつ出す", seen, [["根拠", "ev"], ["元の文", "src"], ["聞くこと", "next"]]);
    eq("360 幅で、横にはみ出さない", await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    await shot("narrow");
    // 前の分析
    await page.unroute("**/api/run/fx-issues");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.reload();
    await page.waitForSelector("#anBody [data-is]");
    eq("出どころの欄が無い、前の分析は、足した物が 1 つも出ない", [await count("#anBody .fr-row.is"), await count("#anBody .oline, #anBody .or, #anBody .mrow, #anBody .fr-row.o, #drBody .pane.src, #anBody .nm svg, #drBody .ev .lab svg.si")], [VIEW.issues.length, 0]);
  } catch (e) {
    check(`操作の途中で止まった: ${String(e.message).split("\n")[0]}`, false);
    if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `origins-${theme}-FAILED.png`) }).catch(() => {});
  }
  check(`コンソールのエラー・警告・失敗した要求が 0（${theme}）`, errs.length === 0, errs.join(" / "));
  await ctx.close();
}

/** 返事を待つ間と、返事が失敗し続ける時 */
async function passWait(theme) {
  console.log(`\n[返事を待つ間: ${theme}]`);
  const hold = {}, gate = new Promise((r) => { hold.open = r; }), known = { on: true };
  const { ctx, page, errs } = await newPage(browser, srv3.url, { theme, run: "fx-issues", width: 1280, height: 800, before: async (page) => {
    await page.route("**/api/index", async (route) => { const res = await route.fetch(), json = await res.json(); if (!known.on) for (const r of json.runs) delete r.issues; await route.fulfill({ response: res, json }); });
    await page.route("**/api/run/fx-issues", async (route) => { await gate; await route.continue(); });
  } });
  const shot = async (n) => { if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `wait-${theme}-${n}.png`), animations: "disabled" }); };
  const top = () => page.evaluate(() => ["#anBody .fr-row.is", "#anBody .fr-row.is .kd", "#anBody .fr-row.is .nm", "#anBody .fr-row.is .vl", "#anBody .seg", "#drawer", "#drBody .next"].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [r.left, r.top]; }));
  const run = "**/api/run/fx-issues", calls = { n: 0 };
  try {
    await page.waitForSelector("#anBody .fr-row .sk");
    const boxed = await page.evaluate(() => Math.ceil(document.querySelector("#anBody").parentElement.clientHeight / 36));
    eq("待つ間は、課題の数だけ（画面に入る分まで）仮の行を出す", [await page.locator("#anBody .fr-row.is").count() >= Math.min(VIEW.issues.length, boxed) && await page.locator("#anBody .fr-row.is").count() <= VIEW.issues.length, await page.locator("#anBody [role=status]").innerText(), await page.locator("#anBody").getAttribute("aria-busy")], [true, "読み込み中…", "true"]);
    eq("左の一覧は、先に来た返事から出る", await page.locator('#listRuns [data-run="fx-issues"] .meta').innerText(), String(VIEW.issues.length));
    const was = await top();
    await shot("rows");
    hold.open();
    await page.waitForSelector("#anBody [data-is]");
    const now = await top(), far = Math.max(...was.map(([x, y], i) => Math.max(Math.abs(x - now[i][0]), Math.abs(y - now[i][1]))));
    eq("中身が来ても、行・種類・題・大きさ・引き出しの位置は動かない（3px まで）", [far <= 3, await page.locator(".sk").count(), await page.locator("#anBody").getAttribute("aria-busy")], [true, 0, "false"]);
    eq("課題の数が分かる Run は、一覧で課題の印と数を出し、重さの印を出さない", await page.locator('#listRuns [data-run="fx-issues"] .meta use').evaluateAll((l) => l.map((e) => e.getAttribute("href"))), ["#k-find"]);
    check(`待つ間のエラーが 0（${theme}）`, errs.length === 0, errs.join(" / "));
    // 数の無い、前の版の返事
    known.on = false;
    await page.unroute(run);
    await page.route(run, () => {});
    await page.reload();
    await page.waitForSelector("#anBody .fr-row .sk");
    await page.waitForSelector('#listRuns [data-run="fx-issues"]');
    eq("課題の数が無ければ、仮の行は 6 つ", await page.locator("#anBody .fr-row.is").count(), 6);
    known.on = true;
    // ---------- 失敗し続ける ----------
    await page.unroute(run);
    await page.route(run, (route) => { calls.n++; return route.fulfill({ status: 500, json: { error: "読めない記録" } }); });
    await page.reload();
    const again = page.locator('.view.on [data-act="reload"]');
    await again.waitFor();
    const first = calls.n;
    await page.evaluate(async () => { for (let i = 0; i < 20; i++) { window.__studio.renderAll(); await new Promise((r) => setTimeout(r, 40)); } });
    eq("失敗したら、描き直しても取り直さず、理由と「もう一度」を出す", [calls.n - first, await page.locator("#anBody .empty").innerText().then((t) => t.split(/\s*\n\s*/)), await page.locator(".sk:visible").count()], [0, ["読めなかった", "読めない記録", "もう一度"], 0]);
    await shot("missed");
    await page.click('#modeSeg [data-mode="studio"]');
    await page.waitForTimeout(400);
    eq("Studio でも、取り直さずに同じ面を出す", [calls.n - first, await page.locator("#viewStudio .empty .t").innerText()], [0, "読めなかった"]);
    await page.click('#modeSeg [data-mode="analyze"]');
    await again.click();
    await page.waitForFunction((n) => document.querySelector('.view.on [data-act="reload"]') && n, 1);
    await page.waitForTimeout(400);
    eq("「もう一度」を押した時だけ、1 回取り直す", calls.n - first, 1);
    await page.unroute(run);
    await again.click();
    await page.waitForSelector("#anBody [data-is]");
    eq("返事が戻れば、課題の一覧になる", [await page.locator("#anBody .fr-row.is").count(), await page.locator("#app.drawer-open").count()], [VIEW.issues.length, 1]);
  } catch (e) {
    check(`操作の途中で止まった: ${String(e.message).split("\n")[0]}`, false);
    if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `wait-${theme}-FAILED.png`) }).catch(() => {});
  }
  await ctx.close();
}

const INTERRUPT = VIEW.issues.find((x) => x.size.of === "interrupt");
const WORD = { copy: "写す", type: "書く", find: "探す", wait: "待つ", away: "席を立つ", interrupt: "割り込み", due: "締め切り", late: "18 時過ぎ", ways: "読み方", asked: "聞かれる", blocked: "同じ 1 日を" };
const NAMES = { watanabe: "渡辺", sato: "佐藤", takahashi: "高橋", ito: "伊藤", kato: "加藤" };
const hhmm = (t) => `${String(Math.floor(t / 3600000)).padStart(2, "0")}:${String(Math.floor(t / 60000) % 60).padStart(2, "0")}`;

async function passIssues(theme) {
  console.log(`\n[${theme} / 課題]`);
  // Studio の 1 日にも、同じ 3 通りの連絡を出す。開いた後に差し替えると、先に読み込まれて間に合わないことがある
  const before = (page) => page.route("**/api/run/fx-issues/trial/1", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), messages: TOLD.map(({ ref, ...m }) => ({ ...m, facts: ref.facts })) } });
  });
  const { ctx, page, errs } = await newPage(browser, srv3.url, { theme, run: "fx-issues", width: 1280, height: 800, before });
  const shot = async (n) => { if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `${theme}-issues-${n}.png`), animations: "disabled" }); };
  const text = async (sel) => (await page.locator(sel).first().textContent()) ?? "";
  const ids = () => page.locator("#anBody .fr-row.is").evaluateAll((l) => l.map((e) => e.dataset.is));
  const cur = () => page.locator('#anBody [data-is][aria-current="true"]').getAttribute("data-is");
  try {
    // ---------- 一覧 ----------
    await page.waitForSelector("#anBody [data-is]");
    eq("分析の済んだ Run は Analyze から開く", await page.evaluate(() => window.__studio.state.mode), "analyze");
    eq("課題は、記録の順のまま 1 つの一覧に出る", await ids(), VIEW.issues.map((x) => x.id));
    // 棒: 並べるのに使った値を、大きさの文字の下に、1 番をいっぱいの長さとして出す
    const bars = () => page.locator("#anBody .fr-row.is").evaluateAll((l) => l.map((r) => { const b = r.querySelector(".vl .wt"), v = r.querySelector(".vl"); return { w: b.offsetWidth / v.clientWidth, px: b.offsetWidth, same: getComputedStyle(b).backgroundColor === getComputedStyle(r.querySelector("svg.si")).color, name: b.getAttribute("aria-label") }; }));
    const drawn = await bars(), given = VIEW.issues.map((x) => x.weight);
    check("棒の長さは、並べるのに使った値の割合", drawn.every((b, i) => Math.abs(b.w - given[i]) < 0.02 || (b.px === 2 && given[i] < 0.02)), JSON.stringify(drawn));
    check("棒は種類の色で、長さを割合で読み上げない", drawn.every((b) => b.same && b.name && !b.name.includes("割")) && drawn[0].name === "失う分が一番大きい。" && drawn[1].name === "失う分は 1 番より小さい。", JSON.stringify(drawn.slice(0, 2)));
    const namedRows = (name) => page.locator("#anBody").getByRole("button", { name }).count();
    eq("行の読み上げでは、大きさや発生回数と棒の説明を別の文にする", [
      await namedRows(/写す 57 分\/日\s*。\s*失う分が一番大きい。/),
      await namedRows(/同じ 1 日を\s*動かした 3 回中 1 回\s*で発生。\s*失う分は 1 番より小さい。/),
    ], [1, 1]);
    const grow = () => page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running" && a.effect.target.classList.contains("wt")).length);
    await page.evaluate(() => { window.__studio.state.fresh = true; window.__studio.renderAll(); });
    eq("棒は、一覧が出るときに伸びる", await grow(), VIEW.issues.length);
    await page.waitForFunction(() => !document.getAnimations().some((a) => a.playState === "running" && a.effect.target.classList.contains("wt")));
    await page.evaluate(() => window.__studio.renderAll());
    eq("描き直しても、もう伸びない", await grow(), 0);
    await page.waitForSelector("#fig .card");
    const seen = (sel) => page.locator(sel).evaluate((e) => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.right <= innerWidth && r.height > 0; });
    check("1280 幅では、押さずに一覧・根拠・次に聞くことが見える", (await seen('#anBody [data-is="i1"]')) && (await seen("#fig")) && (await seen("#drBody .next")));
    check("値の無い数の枠を出さない", !(await page.locator("#anBody .kpi .v").allTextContents()).some((t) => t.includes("—")));
    await shot("list");
    for (const k of ["effort", "strain", "doubt", "gap", "app"]) {
      await page.click(`#anBody [data-kind="${k}"]`);
      eq(`種類で絞る（${k}）`, await ids(), VIEW.issues.filter((x) => x.kind === k).map((x) => x.id));
    }
    await page.click('#anBody [data-kind="all"]');

    // ---------- 根拠と質問 ----------
    /** 引用のある絵を開き、文が 1 つも切れないことと、決め手の言葉だけに印が付くことを見る。最後に、書類が 5 つ並ぶ絵を開いたままにする */
    const wholeQuotes = async (at) => {
      const five = VIEW.issues.find((x) => x.evidence.type === "docs" && x.evidence.sources.length + x.evidence.outputs.length === 5), cut = [];
      for (const x of [...VIEW.issues.filter((x) => x.evidence.type === "messages"), five]) {
        await page.click(`#anBody [data-is="${x.id}"]`);
        await page.evaluate(() => document.getAnimations().forEach((a) => a.finish()));
        cut.push(...(await page.evaluate(() => {
          const fig = document.querySelector("#fig").getBoundingClientRect();
          return [...document.querySelectorAll("#fig .fld, #fig .tx, #fig .own .lbl")].filter((e) => { const r = e.getBoundingClientRect(); return !e.textContent || e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1 || r.left < fig.left - 1 || r.right > fig.right + 1; }).map((e) => e.textContent);
        })));
      }
      eq(`${at}で、根拠の文が切れない`, cut, []);
      const docs = [...five.evidence.sources, ...five.evidence.outputs.map((o) => o.doc)].flatMap((d) => d.fields);
      eq(`${at}で、引用の全部が出て、決め手の言葉だけに印が付く`, [await page.locator("#fig .fld").allTextContents(), await page.locator("#fig .fld mark").allTextContents()], [docs.map((f) => f.text), docs.map((f) => f.text.slice(...f.words[0]))]);
    };
    const first = VIEW.issues[0].asks[0].to;
    const withRole = `${NAMES[first]}（総務）`;
    const FIG = { docs: ".cards .card", messages: ".mq .mr", day: ".day .lane .clip", source: ".rule .rl-l", screen: ".cap img" };
    const bad = [];
    for (const x of VIEW.issues) {
      await page.click(`#anBody [data-is="${x.id}"]`);
      if (!(await page.locator(`#fig ${x === TRIPS ? ".trips .up" : FIG[x.evidence.type]}`).count())) bad.push(`${x.id} の根拠`);
      const no = String(VIEW.issues.indexOf(x) + 1), asks = await page.locator("#drBody .next .ask-row").evaluateAll((l) => l.map((e) => [e.querySelector(".no").textContent, e.lastElementChild.textContent].join()));
      if (JSON.stringify(asks.sort()) !== JSON.stringify(asksOf(x).map((a) => [no, a.text].join()).sort())) bad.push(`${x.id} の質問`);
      if ((await text("#drTitle .no")) !== no || (await text("#drTitle .tt")) !== x.title) bad.push(`${x.id} の題`);
      // 絵の右上は、一覧と同じ数。続けて働いた長さは、絵の棒の長さで言う
      const size = (await page.locator(`#anBody [data-is="${x.id}"] .sz`).innerText()).trim(), big = x.evidence.type === "source" || x.evidence.type === "screen" ? size : (await page.locator("#fig .big .sz").innerText()).trim();
      if (big !== (x === TRIPS ? size.replace("席を立つ", `席を立つ ${OUT.length} 回で`) : size)) bad.push(`${x.id} の大きさ ${size} / ${big}`);
      if (x.evidence.type !== "source" && x.evidence.type !== "screen" && (await page.locator("#fig .fig-top").evaluate((e) => [e.querySelector("use").getAttribute("href"), e.querySelector(".rl-w").textContent, e.querySelector(".nw").textContent].join())) !== ["#k-hurt", "困っている人", NAMES[x.actor]].join()) bad.push(`${x.id} の困っている人`);
      const heads = page.locator("#drBody .who-h");
      if (!(await heads.evaluateAll((l) => l.every((e) => e.querySelector("use").getAttribute("href") === "#k-askto" && e.querySelector(".rl-w").textContent === "聞く相手")))) bad.push(`${x.id} の聞く相手`);
      const names = await heads.locator(".nw").allTextContents();
      if (x.asks.some((a) => a.to === first) && !names.includes(withRole)) bad.push(`${x.id} の名前と役`);
      if (x.asks.some((a) => a.to === outside) && !names.includes(outside)) bad.push(`${x.id} の役のない相手`);
    }
    eq("全部の課題で、根拠の絵・次に聞くこと・番号・一覧と同じ数・困っている人と聞く相手が出る", bad, []);
    eq("数の前に、何の数かの 1 語が付く", await page.locator("#anBody .fr-row.is .vl").evaluateAll((l) => l.map((e) => e.querySelector(".wd")?.textContent ?? null)), VIEW.issues.map((x) => WORD[x.size.of] ?? null));
    eq("動かした回の 1 つずつに面があり、起きた回だけが濃い", await page.locator(`#anBody [data-is="${VIEW.issues.find((x) => x.size.unit === "trials").id}"] .runs i`).evaluateAll((l) => l.map((e) => e.className)), ["", "on", ""]);
    await page.click(`#anBody [data-is="${INTERRUPT.id}"]`);
    eq("割り込みは、数えた回の全部が、その時刻に出る", await page.locator("#fig .day .up").evaluateAll((l) => l.map((e) => e.title)), INTERRUPT.counted.map((x) => `割り込み ${hhmm(x.from)}`));
    await page.click(`#anBody [data-is="${TRIPS.id}"]`);
    eq("席を立つ課題は、立った回の全部が、1 日の帯に出る", [await page.locator("#fig .trips .up svg").evaluateAll((l) => l.map((e) => e.getAttribute("aria-label"))), await page.locator("#fig .trips .span div").count(), await page.locator("#fig .trips .lane .k-away").count()], [OUT.map((x) => `席を離れる ${hhmm(x.from)}`), OUT.length, OUT.length]);
    await shot("trips");
    await page.click('#anBody [data-is="i1"]');
    eq("矢印の分は、右上と同じ量のときだけ、同じ言葉で出る", [await page.locator("#fig .hop .sz").allInnerTexts(), await page.locator("#fig .out.by").count()], [["写す 21 分", "写す 21 分", "写す 15 分"], 0]);
    await page.click(`#anBody [data-is="${WRITER.id}"]`);
    eq("書類を書いた人が困っている人と別なら、書いた物の上に名前が出る。違う量の混ざる矢印には、分を出さない", [await page.locator("#fig .out.by").innerText(), await page.locator("#fig .hop .sz").count()], [NAMES[WRITER.evidence.actor], 0]);
    await shot("writer");
    await wholeQuotes("1280 幅");
    check("書類が 5 つ並んでも、1280 幅では送らずに全部見える", await page.evaluate(() => { const box = document.querySelector("#fig .cards").getBoundingClientRect(), all = [...document.querySelectorAll("#fig .card")].map((e) => e.getBoundingClientRect()); return all.length === 5 && box.bottom <= innerHeight && all.every((r) => r.top >= box.top - 1 && r.bottom <= box.bottom + 1); }));
    await shot("quotes");
    // ---------- 記録に無かったこと ----------
    await page.click(`#anBody [data-is="${LACKING.id}"]`);
    eq("連絡が無いことは、書類の枠の外に、だれからだれへの線で 1 回だけ出る", [await page.locator("#fig .lk:has(.ln)").evaluateAll((l) => l.map((e) => [...e.querySelectorAll(".pn, b")].map((x) => x.textContent))), await page.locator("#fig .card .lk").count()], [[["佐藤", "高橋", "連絡なし"]], 0]);
    eq("その物に無い言葉・開いていないことは、その物の枠のすぐ下に出る", await page.locator("#fig .cl").evaluateAll((l) => l.map((e) => [e.querySelector(".card .cd-h").textContent, e.querySelector(".card + .lk").textContent])), [["前に作った表", "佐藤は開いていない"], ["見比べる表", "「北町事務機」が無い"]]);
    await page.locator("#fig .outs .card").first().click();
    eq("書類の窓には、書類に書いてある文だけが出る", await page.locator("#lbBody .kv .v").allTextContents(), LACKING.evidence.outputs[0].doc.fields.map((f) => f.text));
    await page.keyboard.press("Escape");
    await shot("lacks");
    await page.click(`#anBody [data-is="${VIEW.issues.find((x) => x.kind === "app").id}"]`);
    await imgLoaded(page, "#fig .cap img");
    await page.click("#fig .cap");
    check("アプリの課題の写真を拡大できる", (await page.locator("#lbVeil.on img").count()) === 1);
    await page.keyboard.press("Escape");
    await page.click('#anBody [data-is="i1"]');
    await page.click('#fig [data-doc="0"]');
    eq("書類の絵を押すと、書類の中身が開く", await page.locator("#lbBody .kv .v").allTextContents(), VIEW.issues[0].evidence.sources[0].fields.map((f) => f.text));
    await page.keyboard.press("Escape");
    check("Esc は書類だけを閉じ、引き出しは残る", (await page.locator("#lbVeil.on").count()) === 0 && (await page.locator("#app.drawer-open").count()) === 1);
    await page.click(`#anBody [data-is="${DUE.id}"]`);
    eq("締め切りの重なる仕事は、名前だけが並ぶ", await page.locator("#fig .job .nm").allTextContents(), JOBS);
    check("仕事の名前は線で締め切りの線に届き、線・旗・名前が絵の枠に収まる", await page.evaluate((n) => {
      const box = (e) => e.getBoundingClientRect(), all = (s) => [...document.querySelectorAll("#fig " + s)].map(box), day = box(document.querySelector("#fig .day")), lines = all(".due-l");
      return lines.length === n && all(".job i").every((r) => lines.every((l) => l.left >= r.left - 1 && l.right <= r.right + 2)) && [...lines, ...all(".up"), ...all(".job .nm")].every((r) => r.left >= day.left - 1 && r.right <= day.right + 1);
    }, DUE.evidence.span.dues.length));
    await shot("due");
    const talk = VIEW.issues.find((x) => x.evidence.type === "messages" && x.evidence.list.some((m) => m.seen != null));
    await page.click(`#anBody [data-is="${talk.id}"]`);
    await page.evaluate(() => document.getAnimations().forEach((a) => a.finish()));
    check("送った時刻と見た時刻は、同じ 1 本の線の両端にある",await page.evaluate(() => [...document.querySelectorAll("#fig .mr:not(.own):not(.miss)")].every((r) => {
      const [bar, ...ends] = [".bar", ".sent", ".end:not(.sent)"].map((s) => r.querySelector(s).getBoundingClientRect()), [l, e] = ends.sort((a, b) => a.left - b.left);
      return Math.abs(l.right - bar.left) <= 2 && Math.abs(e.left - bar.right) <= 2 && ends.every((x) => x.top < bar.top && x.bottom > bar.bottom);
    })));
    await page.click(`#anBody [data-is="${SEEN3.id}"]`);
    await page.evaluate(() => document.getAnimations().forEach((a) => a.finish()));
    eq("見た・開いていない・記録に無い連絡を、印と読み上げで分ける", await page.locator("#fig .mr").evaluateAll((l) => l.map((r) => [r.querySelector(".end:not(.sent)")?.textContent ?? null, r.querySelector(".end:not(.sent) svg")?.getAttribute("aria-label") ?? null, r.classList.contains("miss"), r.getAttribute("aria-label")])), [
      ["10:35", "見た", false, "加藤が 10:35 に送り、高橋が 10:35 に見た"], ["", "開いていない", true, "伊藤が 11:15 に送り、高橋は開いていない"], [null, null, false, "佐藤が 11:40 に高橋へ送った"]]);
    check("見たかどうかが記録に無い連絡の線は、相手まで届く", await page.evaluate(() => { const b = [...document.querySelectorAll("#fig .mr")][2].querySelector(".bar").getBoundingClientRect(), to = [...document.querySelectorAll("#fig .life")].at(-1).getBoundingClientRect(); return Math.abs(b.right - to.left) <= 2; }));
    await shot("seen");
    eq("大きさの文字は、課題の題の言い方に合う", await page.locator(`#anBody [data-is="${UNSEEN.id}"] .vl .sz, #anBody [data-is="${VOICE.id}"] .vl .sz`).allTextContents(), ["開いていない", "届いていない"]);
    await page.click(`#anBody [data-is="${VOICE.id}"]`);
    eq("声の連絡は「届いていない」と読み上げる", [await page.locator("#fig .mr.miss").getAttribute("aria-label"), await page.locator("#fig .mr.miss .end:not(.sent) svg").getAttribute("aria-label")], ["高橋が 14:20 に送り、佐藤に届いていない", "届いていない"]);
    await page.click(`#anBody [data-is="${UNSEEN.id}"]`);
    check("開いていない連絡は、相手の手前で止まる", await page.evaluate(() => { const b = document.querySelector("#fig .mr.miss .bar"), all = document.querySelector("#fig .mq").offsetWidth; return b.offsetLeft + b.offsetWidth < all * 0.75 - 40; }));
    const doubt = VIEW.issues.find((x) => x.kind === "doubt"), clause = VIEW.rules[0].clauses.find((c) => c.ways && c.id !== doubt.evidence.clause);
    await page.click(`#anBody [data-is="${doubt.id}"]`);
    await page.click(`#fig [data-clause="${clause.id}"]`);
    check("決まりの別の文を押すと、割れる場面と聞く相手が替わる", (await text("#fig .fork")).includes(clause.scene) && (await text("#drBody .next")).includes(clause.asks[0].text));
    await page.click('#drTabs [data-tab="detail"]');
    await page.waitForSelector("#drBody .kv");
    check("回数は Detail に、起きた回の番号と一緒に出る", (await text("#drBody")).includes(`${doubt.n} 回中 ${doubt.trials.length} 回（${doubt.trials.map((n) => "#" + n).join(" ")}）`), (await text("#drBody")).slice(0, 80));
    // 評価役のまとまりから来た課題。順番と別の「重さ」は出さない（元の値は JSONL の札で読める）
    await page.click(`#anBody [data-is="${VIEW.issues.find((x) => x.cluster).id}"]`);
    await page.click('#drTabs [data-tab="detail"]');
    await page.waitForSelector("#drBody .jrow");
    eq("課題の Detail に、順番と別の重さの印を出さない", [(await text("#drBody")).includes("severity"), await page.locator("#drBody .jrow svg").count()], [false, 0]);
    await page.click('#drTabs [data-tab="log"]');
    check("元の値は JSONL で読める", (await text("#drBody")).includes('"severity": "medium"'));
    await page.click(`#anBody [data-is="${doubt.id}"]`);
    await page.click('#drTabs [data-tab="log"]');
    // ---------- 次の Run ----------
    const settings = () => page.locator(".next-run").innerText();
    eq("結果を見るタブでは、次の Run の設定を出さない", (await settings()).trim(), "Run");
    const posts = [];
    page.on("request", (r) => { if (r.method() === "POST") posts.push(r.url()); });
    await page.click("#btnRun");
    const dialog = page.getByRole("dialog", { name: "次の Run" });
    eq("Run を押すと、流す設定の見える窓が開く", [await dialog.isVisible(), await page.locator("#rwWorld").inputValue(), await page.locator("#rwScenario").inputValue(), await dialog.getByRole("button", { name: "LLM scripted" }).count(), await dialog.getByRole("button", { name: "試行回数 N=1" }).count()], [true, "fx_world", "fx_scenario", 1, 1]);
    await shot("run");
    await dialog.getByRole("button", { name: "試行回数 N=1" }).click();
    eq("窓で試行回数を替えられる", await page.evaluate(() => window.__studio.state.n), 2);
    await page.evaluate(() => { window.__studio.state.n = 1; window.__studio.renderAll(); });
    await page.locator("#rwWorld").focus();
    await page.keyboard.press("Escape");
    eq("Esc は窓だけを閉じ、フォーカスは Run に戻り、何も流れない", [await dialog.count(), await page.evaluate(() => document.activeElement.id), await page.locator("#app.drawer-open").count(), posts.length], [0, "btnRun", 1, 0]);
    check("JSONL に、根拠の事実がそのまま出る", (await text("#drBody")).includes('"id":"' + doubt.refs[0].facts[0] + '"'));
    const noted = VIEW.issues.find((x) => x.note);
    await page.click(`#anBody [data-is="${noted.id}"]`);
    await page.click('#drTabs [data-tab="detail"]');
    await page.waitForFunction((note) => document.querySelector("#drBody").textContent.includes(note), noted.note.text, { timeout: 5000 });
    check("課題の説明は Detail に出る", true);
    eq("Detail の事実は、説明の回の物で、どの回かが付く", await text("#drBody .which"), `#${noted.note.trial}`);
    await shot("note");

    // ---------- キーボード ----------
    await page.locator('#anBody [data-is="i1"]').focus();
    await page.keyboard.press("Enter");
    await page.locator('#anBody [data-is="i1"]').focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    eq("↓ で次の課題へ移る（フォーカスも付いていく）", [await cur(), await page.evaluate(() => document.activeElement.dataset.is)], ["i3", "i3"]);
    await page.keyboard.press("ArrowUp");
    eq("↑ で前の課題へ戻る", await cur(), "i2");
    await page.keyboard.press("Escape");
    check("Esc で引き出しが閉じ、行の印も消える", (await page.locator("#app.drawer-open").count()) === 0 && (await page.locator('#anBody [data-is][aria-current="true"]').count()) === 0);

    // ---------- 聞くこと ----------
    await page.click('#anBody [data-pane="ask"]');
    const asked = VIEW.issues.filter((x) => x.asks.length), all = VIEW.issues.flatMap(asksOf), groups = () => page.locator("#anBody .ask-g").evaluateAll((l) => l.map((e) => [e.querySelector(".no").textContent, e.querySelector(".kd").textContent, e.querySelector(".nm").textContent, ...[...e.querySelectorAll(".qs span")].map((q) => q.textContent)]));
    const KIND = { effort: "手間", strain: "疲れ", doubt: "迷い", gap: "行き違い", app: "アプリ" }, tos = [...new Set(all.map((a) => a.to))];
    /** 画面と同じ順: 課題の中では、相手ごと */
    const want = (to) => asked.map((x) => [x, asksOf(x).filter((a) => !to || a.to === to)]).filter(([, l]) => l.length).map(([x, l]) => [String(VIEW.issues.indexOf(x) + 1), KIND[x.kind], x.title, ...[...new Set(l.map((a) => a.to))].flatMap((t) => l.filter((a) => a.to === t).map((a) => a.text))]);
    eq("聞くことは、課題ごとに、一覧と同じ番号・種類・題でまとまる。1 つの課題の同じ問いは 1 回だけ", await groups(), want());
    const recipients = await page.locator("#anBody .ask-g .to").allTextContents();
    check("聞くことでも、役があれば名前の直後にかっこで付ける", [withRole, outside].every((name) => recipients.includes("聞く相手 " + name)), recipients.join(" / "));
    eq("相手の名前と数で絞れる", (await page.locator("#anBody [data-to]").evaluateAll((l) => l.map((e) => [e.dataset.to, Number(e.textContent.match(/\d+$/)[0])]))), [["all", all.length], ...tos.map((t) => [t, all.filter((a) => a.to === t).length])]);
    await page.click(`#anBody [data-to="${tos[1]}"]`);
    eq("相手を選ぶと、その人への問いだけになる", [await groups(), await page.evaluate(() => document.activeElement.dataset.to)], [want(tos[1]), tos[1]]);
    const copy = async () => {
      await page.evaluate(() => navigator.clipboard.writeText(""));
      await page.click('#anBody [data-act="copy-asks"]');
      await page.waitForFunction(async () => (await navigator.clipboard.readText()) !== "");
      return (await page.evaluate(() => navigator.clipboard.readText())).split(/\r?\n/);
    };
    const one = await copy();
    check("Copy は、今見えている相手の分だけ", one.filter((l) => /^\S.*（.*）$/.test(l) && !/^(- |\d)/.test(l)).length === 1 && one[0].startsWith(NAMES[tos[1]]), one.join(" / ").slice(0, 120));
    await page.click('#anBody [data-to="all"]');
    await page.locator("#anBody .ask-g").nth(2).click();
    eq("まとまりを押すと、その課題が下に開き、そのまとまりだけに印が付く", [await text("#drTitle .tt"), await page.locator('#anBody .ask-g[aria-current="true"]').evaluateAll((l) => l.map((e) => e.dataset.is))], [asked[2].title, [asked[2].id]]);
    await page.locator("#anBody .ask-g").nth(2).focus();
    await page.keyboard.press("ArrowDown");
    eq("聞くことでも、↓ で次の課題へ移る", [await cur(), await page.evaluate(() => document.activeElement.dataset.is)], [asked[3].id, asked[3].id]);
    await page.keyboard.press("Escape");
    const lines = await copy(), uniq = [...new Set(all.map((a) => `${a.to}|${a.text}`))];
    check("Copy も役がなければ名前だけ", lines.includes(outside));
    eq("Copy は、同じ人への同じ問いを 1 回だけ書く", lines.filter((l) => l.startsWith("- ")).sort(), uniq.map((k) => "- " + k.split("|")[1]).sort());
    check("Copy は、相手・課題の番号と題・問いの順", lines[0] === "高橋（総務）" && lines[1] === `1. ${VIEW.issues[0].title}` && lines[2] === `- ${VIEW.issues[0].asks[0].text}`, lines.slice(0, 3).join(" / "));
    await shot("asks");
    await page.click('#anBody [data-pane="list"]');

    // ---------- Studio ----------
    const doc = VIEW.issues[0], days = VIEW.days.filter((d) => d.trial === 1);
    await page.click(`#anBody [data-jump-is="${doc.id}"]`);
    await page.waitForSelector("#viewStudio.on #trace:not([hidden])");
    eq("課題から Studio へ移ると、関わる手に色が付く", [(await text("#trace")).includes(doc.title), await page.locator("#tlBody .clip.mk").count()], [true, doc.refs[0].steps.length]);
    await page.click('#trace [data-trace="1"]');
    check("次の手へたどれる", (await text("#trace .tr-n")).startsWith("2 /"));
    eq("1 日の線がある人の行に、疲れの線・休み・割り込みと締め切りの印が出る",
      [await page.locator("#tlBody .strain").count(), await page.locator("#tlBody .rest").count(), await page.locator("#tlBody .up").count()],
      [days.length, days.flatMap((d) => d.acts.filter((a) => a.act === "rest")).length, days.flatMap((d) => [...d.interrupts, ...d.dues]).length]);
    const flows = await page.evaluate(() => ({
      lines: [...document.querySelectorAll("#tlBody .flow path")].map((e) => { const a = e.getPointAtLength(0), b = e.getPointAtLength(e.getTotalLength()); return { miss: e.classList.contains("miss"), dx: b.x - a.x, dy: Math.abs(b.y - a.y) }; }),
      marks: [...document.querySelectorAll("#tlBody .fl-i.miss")].map((e) => e.title),
    }));
    eq("1 日の線でも、印が付くのは開いていない連絡だけ", [flows.lines.map((l) => l.miss), flows.marks], [[false, true, false], [`高橋 · 開いていない · ${TOLD[1].text}`]]);
    check("見たかどうかが記録に無い連絡は、送った時刻のまま相手の行まで届く", Math.abs(flows.lines[2].dx) < 1 && flows.lines[2].dy > 20, JSON.stringify(flows.lines));
    const acts = days.flatMap((d) => d.acts).filter((a) => a.steps.length === 1).sort((a, b) => b.to - b.from - (a.to - a.from)), long = acts[0], hour = acts.find((a) => a.to - a.from === 3600000);
    const width = (a) => page.locator(`#tlBody [data-clip="s${a.steps[0]}"]`).evaluate((e) => e.offsetWidth + 2);
    check("手は、かかった時間の長さで描く", Math.abs((await width(long)) / (await width(hour)) - (long.to - long.from) / 3600000) < 0.1);
    await page.click("#trialSeg [data-trial='2']");
    await page.waitForSelector("#trialSeg [data-trial='2'][aria-selected='true']");
    check("ほかの回を押すと、その回の同じ課題をたどれる", (await text("#trace")).includes(doc.title));
    eq("手の無い、席を離れていた間も、その長さで描く", await page.locator("#tlBody span.clip.idle").evaluateAll((l) => l.map((e) => e.textContent)), AWAY.map((a) => a.title));
    check("Studio のタブには、次の Run の設定が出ている", /scripted[\s\S]*N=1/.test(await settings()));
    await shot("studio");

    // ---------- Compare ----------
    await page.click('#modeSeg [data-mode="compare"]');
    await page.waitForSelector("#selA option", { state: "attached" });
    eq("Compare でも、次の Run の設定を出さない", (await settings()).trim(), "Run");
    await page.selectOption("#selB", "fx-light");
    await page.selectOption("#selA", "fx-issues");
    for (const [name, want, deg] of [["fx-light", "A のほうが重い", "-9deg"], ["fx-even", "差があるとは言えない", "0deg"], ["fx-heavy", "B のほうが重い", "9deg"]]) {
      await page.selectOption("#selB", name);
      await page.waitForFunction((w) => { const e = document.querySelector("#cmpBody .scale .vd"); return e && e.textContent === w; }, want);
      const n = (sel) => page.locator("#cmpBody " + sel).count();
      eq(`天秤: ${want}`, [await page.locator("#cmpBody .scale").evaluate((e) => e.style.getPropertyValue("--deg")), await n(".scale .heavy"), await n(".wr:not(.h)"), await n(".wr .b"), await n(".wy")], [deg, deg === "0deg" ? 0 : 1, 3, deg === "0deg" ? 0 : 2, deg === "0deg" ? 0 : 1]);
    }
    const who = page.locator("#cmpBody [data-who]");
    await who.nth(1).click();
    eq("2 本の 1 日を、人で切り替えられる", [await who.nth(1).getAttribute("aria-pressed"), await page.locator("#cmpBody .two .lane").count()], ["true", 2]);
    await page.click("#cmpBody [data-fr] >> nth=0");
    check("比較の行からも、課題の根拠が開く", (await page.locator("#fig .cap img").count()) === 1);
    await page.click('#drTabs [data-tab="detail"]');
    await page.waitForSelector("#drBody .jrow");
    eq("比較の Detail の印は、今までどおり", [(await text("#drBody")).includes("severity"), await page.locator("#drBody .jrow svg").count()], [true, 1]);
    await page.click('#drTabs [data-tab="ev"]');
    await shot("compare");

    // ---------- 360 幅・動きを減らす設定 ----------
    await page.setViewportSize({ width: 360, height: 740 });
    await page.click("#btnBrowser");
    for (const m of ["compare", "studio", "analyze"]) {
      await page.click(`#modeSeg [data-mode="${m}"]`);
      await page.waitForSelector(`#view${m[0].toUpperCase() + m.slice(1)}.on`);
      eq(`360 幅で横にはみ出さない（${m}）`, await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    }
    await wholeQuotes("360 幅");
    await shot("narrow");
    await page.click('#anBody [data-is="i2"]');
    check("360 幅では根拠だけが出て、聞くことは切り替えで見る", (await page.locator("#drBody .ev").isVisible()) && !(await page.locator("#drBody .next").isVisible()));
    await page.click('#drTabs [data-tab="next"]');
    check("360 幅で「聞くこと」に切り替えられる", (await page.locator("#drBody .next").isVisible()) && !(await page.locator("#drBody .ev").isVisible()));
    await page.emulateMedia({ reducedMotion: "reduce" });
    // 設定の前に始まった動き（Studio の連絡が届く動き）が終わってから、新しく始まる動きだけを見る
    await page.waitForFunction(() => document.getAnimations().length === 0);
    await page.click('#drTabs [data-tab="ev"]');
    await page.click('#drBody [data-act="again"]');
    eq("動きを減らす設定では、動きが 0", await page.evaluate(() => document.getAnimations().length), 0);
  } catch (e) {
    check(`操作の途中で止まった（課題）: ${String(e.message).split("\n")[0]}`, false);
    if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `${theme}-issues-FAILED.png`) }).catch(() => {});
  }
  check(`コンソールのエラー・警告・失敗した要求が 0（${theme}・課題）`, errs.length === 0, errs.join(" / "));
  await ctx.close();
}

try {
  await passStop("dark");
  await passStop("light");
  await passIntake("dark");
  await passIntake("light");
  await passDays("dark");
  await passDays("light");
  for (const k of Object.keys(aiEnv)) delete process.env[k];
  await passBare();
  await passOld();
  await passWait("dark");
  await passWait("light");
  await passOrigins("dark");
  await passOrigins("light");
  await passIssues("dark");
  await passIssues("light");
  await pass("dark");
  await pass("light");
  await pass2b("dark");
  await pass2b("light");
  await pass3d("dark");
  await pass3d("light");
} finally {
  await browser.close();
  await srv.close();
  await srv2.close();
  await srv3.close();
  await srv4.close();
  api.closeAllConnections();
  api.close();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(root2, { recursive: true, force: true });
  fs.rmSync(root3, { recursive: true, force: true });
  fs.rmSync(root4, { recursive: true, force: true });
}
console.log(`\nUI smoke: ${results.length - failed}/${results.length} 件 OK${failed ? `、${failed} 件 NG` : ""}`);
code = failed ? 1 : 0;
process.exit(code);
