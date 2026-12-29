// Studio の試験用データ。Run Artifact（docs/artifact-schema.md）の形をした小さな runs/ を tmp に作る。
// 本物の runs/ は git に入れないので、試験と Playwright の smoke はこれで動く。
// - fx-a: 試行 2 本・摩擦 2 つ（c1 high app_ux・c2 low work_process）・自動テスト 1 つ（採用）
// - fx-b: 試行 2 本・摩擦 2 つ（c1' は fx-a の c1 と題が同じ = 継続、c3 は新規）。c2 は解消
// - 画面の写真は小さな PNG（zlib で作る）
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const T0 = 32_400_000; // 09:00
const tc = (ms: number) => {
  const s = Math.floor(ms / 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
};

/** 単色 + 帯の PNG（画面の写真の代わり）。 */
export function tinyPng(w = 320, h = 180, rgb: [number, number, number] = [236, 240, 246]): Buffer {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const o = y * (w * 3 + 1);
    raw[o] = 0;
    for (let x = 0; x < w; x++) {
      const bar = y < 24 || (x > 40 && x < 280 && y > 60 && y < 84);
      const c = bar ? [58, 90, 160] : rgb;
      raw[o + 1 + x * 3] = c[0];
      raw[o + 2 + x * 3] = c[1];
      raw[o + 3 + x * 3] = c[2];
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // 8 bit
  ihdr[9] = 2; // RGB
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const jsonl = (xs: unknown[]) => xs.map((x) => JSON.stringify(x)).join("\n") + "\n";
const wj = (f: string, v: unknown) => fs.writeFileSync(f, JSON.stringify(v, null, 2));

interface ClusterSpec {
  id: string;
  title: string;
  cause: "app_ux" | "system_error" | "work_process" | "simulation_artifact";
  severity: "high" | "mid" | "low";
  /** どの試行に出たか（1 始まり） */
  trials: number[];
  /** 試行ごとの、Finding が指す手の番号 */
  step: number;
}

function writeTrial(runId: string, dir: string, n: number, opts: { clusters: ClusterSpec[]; completed: boolean; withError: boolean }) {
  fs.mkdirSync(path.join(dir, "screenshots"), { recursive: true });
  const id = (i: number) => `f${String(i).padStart(4, "0")}`;
  let seq = 0;
  const facts: Record<string, unknown>[] = [];
  const add = (t: number, rest: Record<string, unknown>) => {
    const f = { id: id(++seq), t: T0 + t, tc: tc(T0 + t), w: "2026-11-25T17:41:17.486Z", ...rest };
    facts.push(f);
    return f.id as string;
  };
  add(0, { type: "run_started", run_id: `${runId}-t0${n}`, trial: n, world: "fx_world", scenario: "fx_scenario", llm: "scripted" });
  add(0, { type: "event_fired", event_id: "deploy-notice", event_type: "deploy", kind: "mail", ok: true });
  add(0, { type: "mail_sent", by: "event:deploy-notice", from: "it@example.test", to: ["tanaka@example.test"], subject: "導入のお知らせ", mail_id: "m1" });

  const actions: { actor: string; at: number; action: Record<string, unknown>; result: string; ok?: boolean }[] = [
    { actor: "tanaka", at: 0, action: { type: "inbox" }, result: "受信メール 1 通" },
    { actor: "sato", at: 4000, action: { type: "wait", seconds: 300 }, result: "5 分待った" },
    { actor: "tanaka", at: 9000, action: { type: "goto", url: "http://app.test/" }, result: "開いた" },
    { actor: "tanaka", at: 21000, action: { type: "click", ref: "e12" }, result: "クリックできなかった（ダイアログが手前にある）", ok: false },
    { actor: "tanaka", at: 33000, action: { type: "fill", ref: "e137", text: "依頼文" }, result: "入力した" },
    { actor: "tanaka", at: 48000, action: { type: "click", ref: "e140" }, result: "送信した" },
  ];
  const stepOf: number[] = [];
  const counters: Record<string, number> = {};
  const steps: unknown[] = [];
  let globalStep = 0;
  actions.forEach((a, i) => {
    globalStep++;
    stepOf[i] = globalStep;
    counters[a.actor] = (counters[a.actor] ?? 0) + 1;
    const t = T0 + a.at;
    steps.push({
      step: globalStep,
      t,
      actor: a.actor,
      observation_excerpt: `## いまの時刻\n${tc(t).slice(0, 5)}`,
      thought: `${a.actor} は ${String(a.action.type)} を選んだ`,
      action: a.action,
      result: a.result,
      llm: { wall_ms: 10, input_tokens: 1, output_tokens: 1, cost_usd: 0 },
      tc: tc(t),
      w: "2026-11-25T17:41:29.659Z",
    });
    add(a.at, { type: "action_result", actor: a.actor, step: globalStep, kind: "browser", action: String(a.action.type), desc: String(a.action.type), ok: a.ok !== false, ms: 3, rtt: 5 });
  });
  // 写真（4 手目＝クリック失敗の直後）
  const shotName = `004-tanaka.png`;
  fs.writeFileSync(path.join(dir, "screenshots", shotName), tinyPng());
  const shotFact = add(22000, { type: "screenshot", actor: "tanaka", step: 4, path: `screenshots/${shotName}`, url: "http://app.test/" });
  if (opts.withError) add(23000, { type: "http_error", actor: "tanaka", step: 4, status: 500, url: "http://app.test/api/x" });
  add(52000, { type: "mail_received", actor: "sato", mail_id: "m2", subject: "完了" });
  if (opts.completed) add(60000, { type: "stop_condition_met", condition: "file_created" });
  add(61000, { type: "run_finished", stop_reason: opts.completed ? "stop_condition" : "limit:max_llm_calls" });

  fs.writeFileSync(path.join(dir, "facts.jsonl"), jsonl(facts));
  fs.writeFileSync(path.join(dir, "actors.jsonl"), jsonl(steps));
  wj(path.join(dir, "run_meta.json"), {
    run_id: `${runId}-t0${n}`,
    trial: n,
    world: "fx_world",
    scenario: "fx_scenario",
    stop_reason: opts.completed ? "stop_condition" : "limit:max_llm_calls",
    virtual_start_ms: T0,
    virtual_end_ms: T0 + 61000,
    wall_ms: 1234,
    llm_provider: "scripted",
    llm_calls: actions.length,
    cost_usd: 0,
  });
  wj(path.join(dir, "metrics.json"), {
    outcome: { completed: opts.completed, completion_min: opts.completed ? 1 : null },
    rates: { app_error_rate: 0.1, outside_target_rate: 0, retries: 0 },
    goals: [],
  });
  wj(path.join(dir, "scenario.json"), { name: "fx_scenario", start: "09:00", events: [{ id: "deploy-notice", type: "deploy", at: "09:00", action: { kind: "mail" } }] });
  wj(path.join(dir, "resolved_world.json"), {
    world: { name: "fx_world", infrastructure: { workstations: {} }, actors: [{ id: "tanaka", name: "田中" }, { id: "sato", name: "佐藤" }] },
    resolved: {},
  });
  // この試行の Judge
  const findings = opts.clusters
    .filter((c) => c.trials.includes(n))
    .map((c) => ({
      title: c.title,
      signature: `${c.id}-signature`,
      cause: c.cause,
      severity: c.severity,
      actor: "tanaka",
      steps: [stepOf[c.step - 1] ?? 4],
      evidence: { facts: [shotFact], screenshots: [`screenshots/${shotName}`], time: tc(T0 + 22000) },
      observed: `${c.title}（観察）`,
      actor_view: "ダイアログが手前に残って見えた",
      impact: "操作が 1 回無駄になった",
    }));
  wj(path.join(dir, "judge.json"), { trial: n, findings });
  return findings.length;
}

function writeRun(runsDir: string, runId: string, clusters: ClusterSpec[], completedTrials: number[]) {
  const dir = path.join(runsDir, runId);
  const nTrials = 2;
  const members: Record<string, { trial: number; index: number }[]> = {};
  const trialsJudge: unknown[] = [];
  for (let n = 1; n <= nTrials; n++) {
    const td = path.join(dir, `trial-0${n}`);
    writeTrial(runId, td, n, { clusters, completed: completedTrials.includes(n), withError: n === 1 });
    const mine = clusters.filter((c) => c.trials.includes(n));
    mine.forEach((c, index) => (members[c.id] = [...(members[c.id] ?? []), { trial: n, index }]));
    trialsJudge.push(JSON.parse(fs.readFileSync(path.join(td, "judge.json"), "utf8")));
  }
  const cl = clusters.map((c) => ({
    id: c.id,
    title: c.title,
    cause: c.cause,
    severity: c.severity,
    members: members[c.id] ?? [],
    trials: c.trials,
    k: c.trials.length,
    n: nTrials,
    rate: Math.round((c.trials.length / nTrials) * 1000) / 1000,
  }));
  wj(path.join(dir, "judge.json"), { run_dir: runId, model: "fixture", n: nTrials, trials: trialsJudge, clusters: cl });
  wj(path.join(dir, "summary.json"), { run_id: runId, world: "fx_world", scenario: "fx_scenario", runs: nTrials, completed: completedTrials.length });
  const aggregate = {
    run_id: runId,
    world: "fx_world",
    scenario: "fx_scenario",
    n: nTrials,
    completed: completedTrials.length,
    completion_rate: completedTrials.length / nTrials,
    completion_min_median: completedTrials.length ? 1 : null,
    completion_min: [1, null],
    app_error_rate: 0.1,
    app_errors: 1,
    browser_ops: 10,
    outside_target_rate: 0,
    retries_total: 0,
    retries_per_trial: [0, 0],
    actor_blocked_rate: 0,
    goals: [],
    notes_total: 0,
    reread_ratio: null,
    cost: { actor_usd: 0, ai_stand_in_usd: 0, judge_usd: 0, spec_usd: 0, total_usd: 0, per_trial_usd: [0, 0] },
    tokens: { actor_input: 0, actor_output: 0, actor_cache_creation: 0, actor_cache_read: 0 },
    llm_calls: { actor: 12, ai_stand_in: 0, judge: 0, spec: 0 },
  };
  const first = cl[0];
  const specs = first ? { convention: "fixture", min_k: 1, specs: [{ cluster: first.id, title: first.title, rate: first.rate, k: first.k, n: first.n, file: `specs/${first.id}.spec.ts`, attempts: [{ status: "failed", duration_ms: 1200 }], status: "adopted", duration_ms: 1200 }], skipped_clusters: [] } : null;
  wj(path.join(dir, "analysis.json"), { aggregate, clusters: cl, specs });
  fs.writeFileSync(path.join(dir, "digest.md"), `# Friction Digest（${runId}）\n\n${cl.map((c) => `- [${c.cause}/${c.severity}] ${c.title} (${c.k}/${c.n})`).join("\n")}\n`);
  if (first) {
    fs.mkdirSync(path.join(dir, "specs"), { recursive: true });
    fs.writeFileSync(path.join(dir, "specs", `${first.id}.spec.ts`), `import { test, expect } from "@playwright/test";\n\ntest("${first.id}: ${first.title}", async ({ page }) => {\n  await page.goto("http://app.test/");\n  await expect(page.locator("#dialog")).toBeVisible();\n});\n`);
    wj(path.join(dir, "specs", "results.json"), { convention: "fixture", min_k: 1, specs: specs?.specs ?? [], skipped_clusters: [] });
  }
}

// ---------- Phase 2b（Checkpoint と分岐・デスクトップの手）。docs/artifact-schema.md §8 の形。makeFixture には含めない ----------
// - fx-cp : 親の Run（Run のフォルダーがそのまま 1 試行）。Checkpoint t-0905（取れた）と t-1500（取れず）。checkpoints/ に秘密の見本（SENTINEL_TOKEN）を置く
// - fx-br : fx-cp の t-0905 から分かれた Run。Scenario を変え、Event を 1 つ足し 1 つ使わず、復元の検査が付く
// - fx-gui: デスクトップの手（gui_*）の Run。失敗（BAD_REF）が 1 つ、デスクトップの画面の写真、metrics の desktop_ops
export const SENTINEL_TOKEN = "SENTINEL-0123456789abcdef-must-never-be-served";

interface MiniOpts {
  runId: string;
  actors?: { id: string; name: string; [k: string]: unknown }[];
  facts: Record<string, unknown>[];
  steps: Record<string, unknown>[];
  meta: Record<string, unknown>;
  scenario?: Record<string, unknown>;
  metrics?: Record<string, unknown>;
  restoreCheck?: Record<string, unknown>;
  shots?: string[];
}

export function writeMini(dir: string, o: MiniOpts) {
  fs.mkdirSync(path.join(dir, "screenshots"), { recursive: true });
  const withTc = (x: Record<string, unknown>, i: number) => ({ id: `f${String(i + 1).padStart(4, "0")}`, tc: tc(x.t as number), w: "2026-11-25T19:54:13.236Z", ...x });
  fs.writeFileSync(path.join(dir, "facts.jsonl"), jsonl(o.facts.map(withTc)));
  fs.writeFileSync(path.join(dir, "actors.jsonl"), jsonl(o.steps.map((s) => ({ llm: { wall_ms: 5, input_tokens: 1, output_tokens: 1, cost_usd: 0 }, tc: tc(s.t as number), w: "2026-11-25T19:54:13.236Z", ...s }))));
  wj(path.join(dir, "run_meta.json"), { run_id: o.runId, trial: 1, world: "fx_world", llm_provider: "scripted", ...o.meta });
  wj(path.join(dir, "metrics.json"), o.metrics ?? {});
  wj(path.join(dir, "scenario.json"), o.scenario ?? { name: "fx_scenario", start: "09:00", events: [] });
  wj(path.join(dir, "resolved_world.json"), { world: { name: "fx_world", infrastructure: { workstations: {} }, actors: o.actors ?? [{ id: "tanaka", name: "田中" }, { id: "sato", name: "佐藤" }] }, resolved: {} });
  if (o.restoreCheck) wj(path.join(dir, "restore_check.json"), o.restoreCheck);
  for (const s of o.shots ?? []) fs.writeFileSync(path.join(dir, "screenshots", s), tinyPng());
}

export function addPhase2bFixture(fx: Fixture) {
  const T = (ms: number) => T0 + ms;
  const step = (n: number, t: number, action: Record<string, unknown> | null, result: string, extra: Record<string, unknown> = {}) => ({
    step: n, t, actor: "tanaka", observation_excerpt: `## いまの時刻\n${tc(t).slice(0, 5)}`, thought: `${String(action?.type ?? "待つ")} を選んだ`, action, result, ...extra,
  });

  // --- 親: fx-cp ---
  const cp = path.join(fx.runsDir, "fx-cp");
  const cpMeta = {
    id: "t-0905",
    trigger: { kind: "at", at: "09:05", at_ms: T(300000) },
    virtual_t: "09:05:00", virtual_t_ms: T(300000), dir: "checkpoints/t-0905",
    sizes: { volumes_bytes: 2_097_152, state_bytes: 4_096, total_bytes: 2_101_248 },
    timings: { volumes_ms: 120, observe_ms: 80, total_ms: 260 },
    mail_count: 2, fired_events: 1, pending_events: ["late-reminder"], // 実データは fired_events が件数（数）、pending_events が id の配列
  };
  writeMini(cp, {
    runId: "fx-cp",
    facts: [
      { t: T(0), type: "run_started", run_id: "fx-cp", trial: 1, world: "fx_world", scenario: "fx_scenario", llm: "scripted", branch: null },
      { t: T(0), type: "event_fired", event_id: "deploy-notice", event_type: "deploy", kind: "mail", ok: true },
      { t: T(120000), type: "action_result", actor: "tanaka", step: 1, kind: "browser", action: "inbox", desc: "inbox", ok: true, ms: 3, rtt: 5 },
      // checkpoint_taken / _missed の id は、事実の連番ではなく Checkpoint の id（schema §8）
      { id: "t-0905", t: T(300000), type: "checkpoint_taken", trigger: cpMeta.trigger, virtual_t: "09:05:00", sizes: cpMeta.sizes },
      { id: "t-1500", t: T(900000), type: "checkpoint_missed", reason: "not_quiescent" },
      { t: T(960000), type: "run_finished", stop_reason: "checkpoint_done" },
    ],
    steps: [step(1, T(120000), { type: "inbox" }, "受信メール 1 通")],
    meta: { scenario: "fx_scenario", stop_reason: "checkpoint_done", virtual_start_ms: T(0), virtual_end_ms: T(960000), checkpoints: [cpMeta] },
    scenario: { name: "fx_scenario", start: "09:00", events: [{ id: "deploy-notice", type: "deploy", at: "09:00", action: { kind: "mail" } }, { id: "late-reminder", type: "reminder", at: "09:06", action: { kind: "mail" } }] },
  });
  // Checkpoint の本体。秘密（Pleiad のトークン）は UI からは決して配らない。試験は SENTINEL_TOKEN が出ないことを見る
  const cpd = path.join(cp, "checkpoints", "t-0905");
  fs.mkdirSync(path.join(cpd, "volumes"), { recursive: true });
  wj(path.join(cpd, "state.json"), { virtual_t_ms: T(300000), note: "STATE-BODY", pleiad_token: SENTINEL_TOKEN });
  wj(path.join(cpd, "secret.json"), { pleiad_token: SENTINEL_TOKEN });
  fs.writeFileSync(path.join(cpd, "volumes", "data.bin"), SENTINEL_TOKEN);

  // --- 分岐: fx-br ---
  const br = path.join(fx.runsDir, "fx-br");
  const branch = {
    parent_run_id: "fx-cp", parent_trial: null, parent_scenario: "fx_scenario", checkpoint_id: "t-0905", checkpoint_dir: "../fx-cp/checkpoints/t-0905",
    virtual_t_ms: T(300000), virtual_t: "09:05:00", scenario: "fx_scenario_b", same_scenario: false,
    events_added: ["late-reminder"], events_skipped: [{ id: "deploy-notice", reason: "already_fired_in_parent" }],
    restore: { volumes_ms: 120, observe_ms: 80, bytes: 2_097_152, prepare_ms: 300, ok: true, checked: 3, failed: [] },
  };
  writeMini(br, {
    runId: "fx-br",
    facts: [
      { t: T(300000), type: "run_started", run_id: "fx-br", trial: 1, world: "fx_world", scenario: "fx_scenario_b", llm: "scripted", branch },
      { t: T(300000), type: "branch_restored", checkpoint: "t-0905", virtual_t: "09:05:00", ok: true, checked: 3, failed: [], restore: branch.restore },
      { t: T(360000), type: "event_fired", event_id: "late-reminder", event_type: "reminder", kind: "mail", ok: true },
      { t: T(420000), type: "action_result", actor: "tanaka", step: 1, kind: "browser", action: "inbox", desc: "inbox", ok: true, ms: 3, rtt: 5 },
      { t: T(480000), type: "run_finished", stop_reason: "stop_condition" },
    ],
    steps: [step(1, T(420000), { type: "inbox" }, "受信メール 2 通")],
    meta: { scenario: "fx_scenario_b", stop_reason: "stop_condition", virtual_start_ms: T(300000), virtual_end_ms: T(480000), branch },
    scenario: { name: "fx_scenario_b", start: "09:00", events: [{ id: "late-reminder", type: "reminder", at: "09:06", action: { kind: "mail" } }] },
    restoreCheck: {
      ok: true, checked: 3, failed: [], live_check_ms: 90, restore: branch.restore,
      checks: [
        { name: "mail_count", ok: true, detail: "2 == 2" },
        { name: "pleiad_reachable", ok: true, detail: "http://pleiad:7420/?token=***" },
        { name: "volume_hash", ok: true, detail: "matches" },
      ],
    },
  });

  // --- デスクトップの手: fx-gui ---
  const dk = (t: number, n: number, action: string, ok: boolean, extra: Record<string, unknown> = {}) => ({ t, type: "action_result", actor: "tanaka", step: n, kind: "desktop", action, desc: action, ok, ms: 40, rtt: 140, ...extra });
  writeMini(path.join(fx.runsDir, "fx-gui"), {
    runId: "fx-gui",
    facts: [
      { t: T(0), type: "run_started", run_id: "fx-gui", trial: 1, world: "fx_world", scenario: "fx_scenario", llm: "scripted", branch: null },
      dk(T(10000), 1, "gui_open", true),
      dk(T(20000), 2, "gui_look", true),
      { t: T(21000), type: "screenshot", actor: "tanaka", step: 2, path: "screenshots/002-tanaka.png", kind: "desktop", windows: ["supplies_october.ods — LibreOffice Calc"] },
      dk(T(30000), 3, "gui_click", false, { error_code: "BAD_REF", error: "ref e9 が無い" }),
      dk(T(40000), 4, "gui_type", true),
      dk(T(50000), 5, "gui_save", true),
      { t: T(51000), type: "file_modified", actor: "tanaka", step: 5, path: "/mnt/shared/supplies_october.ods", via: "gui", bytes: 14458 },
      { t: T(60000), type: "run_finished", stop_reason: "stop_condition" },
    ],
    steps: [
      step(1, T(10000), { type: "gui_open", target: "supplies_october.ods" }, "開いた"),
      step(2, T(20000), { type: "gui_look" }, "画面を見た", { screenshot: "screenshots/002-tanaka.png" }),
      step(3, T(30000), { type: "gui_click", ref: "e9" }, "ref e9 が無い"),
      step(4, T(40000), { type: "gui_type", text: "30" }, "入力した"),
      step(5, T(50000), { type: "gui_save" }, "保存した"),
    ],
    meta: { scenario: "fx_scenario", stop_reason: "stop_condition", virtual_start_ms: T(0), virtual_end_ms: T(60000) },
    metrics: { outcome: { completed: true, completion_min: 1 }, desktop_ops: { total: 5, ok: 4, success_rate: 0.8, failed_by_code: { BAD_REF: 1 }, avg_rtt_ms: 140, by_action: { gui_open: 1, gui_look: 1, gui_click: 1, gui_type: 1, gui_save: 1 } } },
    shots: ["002-tanaka.png"],
  });
}

// ---------- Phase 3d（待つ・見回りのまとまり）。makeFixture には含めない ----------
// - fx-idle: 田中が 5 秒ごとに inbox・wait・wait（同じ手の繰り返しの警告つき）・look → click → wait・wait。佐藤は wait を 1 つだけ。
//   10 分の Run なので、全体を見渡す倍率では 5 秒の間は数 px。続く小さな手は「待つ・見回り ×4」「×2」にまとまる（佐藤の 1 つはまとめない）
export function addPhase3dFixture(fx: Fixture) {
  const T = (ms: number) => T0 + ms;
  const step = (n: number, t: number, actor: string, action: Record<string, unknown>, result: string, extra: Record<string, unknown> = {}) => ({
    step: n, t, actor, observation_excerpt: `## いまの時刻\n${tc(t).slice(0, 5)}`, thought: `${String(action.type)} を選んだ`, action, result, ...extra,
  });
  const ar = (t: number, n: number, actor: string, action: string) => ({ t, type: "action_result", actor, step: n, kind: "browser", action, desc: action, ok: true, ms: 3, rtt: 5 });
  writeMini(path.join(fx.runsDir, "fx-idle"), {
    runId: "fx-idle",
    facts: [
      { t: T(0), type: "run_started", run_id: "fx-idle", trial: 1, world: "fx_world", scenario: "fx_scenario", llm: "scripted", branch: null },
      ar(T(10000), 1, "tanaka", "inbox"),
      ar(T(12000), 8, "sato", "wait"),
      ar(T(15000), 2, "tanaka", "wait"),
      ar(T(20000), 3, "tanaka", "wait"),
      { t: T(20500), type: "repeated_action", actor: "tanaka", step: 3, action: "wait", count: 2 },
      ar(T(25000), 4, "tanaka", "look"),
      { t: T(25500), type: "screenshot", actor: "tanaka", step: 4, path: "screenshots/004-tanaka.png", kind: "browser" },
      ar(T(30000), 5, "tanaka", "click"),
      { t: T(30500), type: "screenshot", actor: "tanaka", step: 5, path: "screenshots/005-tanaka.png", kind: "browser" },
      ar(T(35000), 6, "tanaka", "wait"),
      ar(T(40000), 7, "tanaka", "wait"),
      ar(T(300000), 9, "sato", "click"),
      ar(T(300000), 10, "sato", "click"),
      { t: T(600000), type: "run_finished", stop_reason: "stop_condition" },
    ],
    steps: [
      step(1, T(10000), "tanaka", { type: "inbox" }, "受信メール 0 通"),
      step(8, T(12000), "sato", { type: "wait", minutes: 1 }, "待った"),
      step(2, T(15000), "tanaka", { type: "wait", minutes: 1 }, "待った"),
      step(3, T(20000), "tanaka", { type: "wait", minutes: 1 }, "待った"),
      step(4, T(25000), "tanaka", { type: "look" }, "画面を見た", { screenshot: "screenshots/004-tanaka.png" }),
      step(5, T(30000), "tanaka", { type: "click", target: "送信" }, "押した", { screenshot: "screenshots/005-tanaka.png" }),
      step(6, T(35000), "tanaka", { type: "wait", minutes: 1 }, "待った"),
      step(7, T(40000), "tanaka", { type: "wait", minutes: 1 }, "待った"),
      // 同じ時刻に 2 つの手（前後の手の移動を確かめる）
      step(9, T(300000), "sato", { type: "click", target: "受付" }, "押した"),
      step(10, T(300000), "sato", { type: "click", target: "確認" }, "押した"),
    ],
    meta: { scenario: "fx_scenario", stop_reason: "stop_condition", virtual_start_ms: T(0), virtual_end_ms: T(600000) },
    shots: ["004-tanaka.png", "005-tanaka.png"],
  });
}

export const FIXTURE_TITLE_SHARED ="ようこそダイアログが手前に残り入力欄がクリックできない";

export interface Fixture {
  root: string;
  runsDir: string;
  worldsDir: string;
  scenariosDir: string;
}

/** root の下に runs/・worlds/・scenarios/ を作る。 */
export function makeFixture(root: string): Fixture {
  const runsDir = path.join(root, "runs");
  const worldsDir = path.join(root, "worlds");
  const scenariosDir = path.join(root, "scenarios");
  for (const d of [runsDir, worldsDir, scenariosDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(worldsDir, "fx_world.yaml"), "name: fx_world\ndescription: 試験用の World\nactors: []\n");
  fs.writeFileSync(path.join(scenariosDir, "fx_scenario.yaml"), "name: fx_scenario\ndescription: 試験用の Scenario\nevents: []\n");
  writeRun(
    runsDir,
    "fx-a",
    [
      { id: "c1", title: FIXTURE_TITLE_SHARED, cause: "app_ux", severity: "high", trials: [1, 2], step: 4 },
      { id: "c2", title: "AI の下書きに確認メモが残る", cause: "work_process", severity: "low", trials: [1], step: 5 },
    ],
    [2],
  );
  writeRun(
    runsDir,
    "fx-b",
    [
      { id: "c1", title: FIXTURE_TITLE_SHARED, cause: "app_ux", severity: "low", trials: [2], step: 4 },
      { id: "c3", title: "送信ボタンが画面の外に出る", cause: "app_ux", severity: "mid", trials: [1], step: 6 },
    ],
    [1, 2],
  );
  return { root, runsDir, worldsDir, scenariosDir };
}
