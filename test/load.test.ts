import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { loadScenario, loadWorld, parseScenario, parseWorld, resolveWorld, ValidationError } from "../src/load.ts";
import { findPleiad } from "../src/parts/pleiad.ts";
import { formatClock, parseClock } from "../src/core/schema.ts";

const worldFile = path.resolve("worlds/pleiad_team.yaml");
const scenarioFile = path.resolve("scenarios/first_task.yaml");

const minimalWorld = () => ({
  name: "t",
  infrastructure: {
    services: {
      pleiad: { kind: "pleiad", repo: "/x" },
      mail: { kind: "mailpit" },
      shared: { kind: "shared_folder", files: [{ path: "a.md", content: "hi" }] },
    },
    workstations: { "ws-a": { location: "room", mail: "a@example.test" } },
  },
  actors: [
    {
      id: "a",
      name: "A",
      role: "r",
      goal: "g",
      tool_proficiency: { browser: "low", files: "mid", mail: "high" },
      workstation: "ws-a",
    },
  ],
  topology: { locations: [{ id: "room", name: "部屋" }] },
});

test("同梱の World / Scenario を読める", () => {
  const { world, baseDir } = loadWorld(worldFile);
  assert.equal(world.actors.length, 3);
  assert.equal(Object.keys(world.infrastructure.workstations).length, 3);
  assert.equal(world.actors.find((a) => a.id === "suzuki")?.behavior, "reactive", "部長は返事をするだけの人");
  assert.equal(world.actors.find((a) => a.id === "tanaka")?.behavior, "active");
  const sc = loadScenario(scenarioFile, world);
  assert.ok(sc.events.length >= 2);
  // 別の Scenario も、同じ World で読める
  loadScenario(path.resolve("scenarios/first_task_preconfigured.yaml"), world);
  const rw = resolveWorld(world, baseDir, () => "abc123");
  assert.equal(rw.resolved.pleiad.commit, "abc123");
  assert.ok(rw.resolved.shared_files.length >= 1);
  assert.match(rw.resolved.shared_files[0].sha256, /^[0-9a-f]{64}$/);
  assert.equal(rw.resolved.actor_locations.tanaka, rw.resolved.actor_locations.sato);
});

test("陽性対照の World / Scenario を読め、アプリの置き場は絶対パスに解決する", () => {
  const { world, baseDir } = loadWorld(path.resolve("worlds/control_office.yaml"));
  const sc = loadScenario(path.resolve("scenarios/control_supply_request.yaml"), world);
  assert.equal(world.infrastructure.services.control.kind, "app");
  assert.equal(sc.events.length, 1);
  const due = /希望納期: (\d{4}\/\d{2}\/\d{2})/.exec(String(sc.events[0].action.body))?.[1];
  assert.ok(sc.date && due && sc.date < due.replaceAll("/", "-"), "依頼日を明記し、希望納期より前にする");
  const rw = resolveWorld(world, baseDir, () => "abc123");
  assert.equal(rw.resolved.apps.control.web.port, 8080);
  const context = rw.resolved.apps.control.containers.web.build!.context;
  assert.ok(path.isAbsolute(context));
  assert.ok(fs.existsSync(path.join(context, "server.js")));
  const source = fs.readFileSync(path.join(context, "server.js"), "utf8");
  assert.doesNotMatch(source, /陽性|陰性|answers\.md|直す問題/);
  // 採点用の答えは、アプリのイメージに渡すフォルダーの外に置く（World から読ませない）
  assert.ok(path.relative(context, path.resolve("fixtures/control-app/answers.md")).startsWith(".."));
});

test("陽性対照の答えは World / Scenario / Actor に書かれていない", () => {
  const files = [path.resolve("worlds/control_office.yaml"), path.resolve("scenarios/control_supply_request.yaml")];
  const banned = [/エラーが発生しました/, /内容を確認・修正/, /空の申請フォーム/, /送信しました。/, /陽性/, /摩擦/];
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    for (const re of banned) assert.ok(!re.test(text), `${path.basename(f)} に ${re} が書かれている`);
  }
});

test("同梱の世界は、対象アプリの版をタグに固定する（HEAD だと対象の変化で見本が壊れる）", () => {
  for (const f of fs.readdirSync("worlds").filter((f) => f.endsWith(".yaml"))) {
    const p = findPleiad(loadWorld(path.join("worlds", f)).world);
    if (p) assert.match(p.service.ref, /^v\d+\.\d+\.\d+/, f);
  }
});

test("既定値: pleiad の ref は HEAD、port は 7420", () => {
  const w = parseWorld(minimalWorld());
  const p = w.infrastructure.services.pleiad;
  assert.ok(p.kind === "pleiad");
  assert.equal(p.ref, "HEAD");
  assert.equal(p.port, 7420);
});

test("未定義の workstation / location / 重複を、まとめて報告する", () => {
  const w: any = minimalWorld();
  w.actors.push({ ...w.actors[0] }); // id 重複 かつ workstation 共有
  w.infrastructure.workstations["ws-b"] = { location: "nowhere", mail: "b@example.test" };
  assert.throws(
    () => parseWorld(w),
    (e: Error) => e instanceof ValidationError && /id が重複/.test(e.message) && /未定義の location nowhere/.test(e.message) && /別の Actor も使っている/.test(e.message),
  );
});

test("Phase 0 に要る Service が欠けたら落とす", () => {
  const w: any = minimalWorld();
  delete w.infrastructure.services.mail;
  assert.throws(() => parseWorld(w), /services に mailpit が要る/);
});

test("zod の型エラーは path 付きで出る", () => {
  const w: any = minimalWorld();
  w.actors[0].tool_proficiency.browser = "expert";
  assert.throws(() => parseWorld(w), /actors\.0\.tool_proficiency\.browser/);
});

test("Scenario: 宛先が World の誰のアドレスでもなければ落とす", () => {
  const { world } = loadWorld(worldFile);
  const bad = {
    name: "s",
    start: "09:00",
    stop: { at: "10:00" },
    events: [{ id: "e1", type: "external", at: "09:01", action: { kind: "mail", from: "x@example.test", to: ["nobody@example.test"], subject: "s", body: "b" } }],
  };
  assert.throws(() => parseScenario(bad, world), /誰のアドレスでもない/);
});

test("Scenario: at も when も無いイベントは落とす / 未定義の service の参照も落とす", () => {
  const { world } = loadWorld(worldFile);
  const addr = Object.values(world.infrastructure.workstations)[0].mail;
  const noTrigger = { name: "s", start: "09:00", stop: { at: "10:00" }, events: [{ id: "e1", type: "external", action: { kind: "mail", from: "x@example.test", to: [addr], subject: "s", body: "b" } }] };
  assert.throws(() => parseScenario(noTrigger, world), /at か when/);
  const badRef = { name: "s", start: "09:00", stop: { at: "10:00" }, events: [{ id: "e1", type: "deploy", at: "09:00", action: { kind: "mail", from: "x@example.test", to: [addr], subject: "s", body: "{{service.nope.url}}" } }] };
  assert.throws(() => parseScenario(badRef, world), /未定義の service nope/);
});

test("Scenario: limits の既定値と条件の入れ子", () => {
  const { world } = loadWorld(worldFile);
  const sc = parseScenario(
    { name: "s", start: "9:00", stop: { at: "11:00", when: { all: [{ mail_exists: { subject: "x" } }, { any: [{ new_files: { dir: "/mnt/shared" } }] }] } } },
    world,
  );
  assert.equal(sc.limits.max_llm_calls, 150);
  assert.equal(sc.events.length, 0);
});

test("時刻の変換", () => {
  assert.equal(parseClock("09:30"), (9 * 60 + 30) * 60_000);
  assert.equal(formatClock(parseClock("09:30") + 5000), "09:30:05");
  assert.throws(() => parseClock("9時"));
});

test("答え合わせの摩擦（ログイン・初回ダイアログ・未送信・Ctrl+Enter）が World / Scenario / 手順書に書かれていない", () => {
  const files = [
    worldFile,
    scenarioFile,
    path.resolve("worlds/pleiad_team_desktop.yaml"),
    // 会社の業務の情報（社員名簿・社内の連絡先）にも、Pleiad の使い方の答えは書かない
    ...["pleiad_guide.md", "staff_directory.md"].map((f) => path.resolve("worlds/files", f)),
  ];
  const banned = [/Ctrl\s*\+\s*Enter/i, /ログイン/, /ダイアログ/, /未送信/, /作業フォルダー/, /ウェルカム/];
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    for (const re of banned) assert.ok(!re.test(text), `${path.basename(f)} に ${re} が書かれている（Actor に答えを教えてしまう）`);
  }
});
