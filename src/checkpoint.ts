// Checkpoint: 世界の時刻 t の状態を取り出して残し、そこから別の Run を始められるようにする。
// 原則: Checkpoint は「時刻 t の世界の状態 = ただの新しい初期状態」。分岐は「World@t を初期状態にして、Scenario の t 以降のイベントを流す」Run の指定。
// World / Scenario の定義には何も足さない（Checkpoint は Run の成果物）。
//
// 取るもの: 名前付きボリューム全部（アプリのデータ・共有フォルダー・各自のホーム・Mailpit）/ アプリの今の版とトークン /
//           Actor の記憶と状態 / エンジンの予定（未発火のイベント）と仮想時計 / ブラウザーの状態（cookie・localStorage・開いている URL）。
// 一貫して取るため、取る間は動いているコンテナを docker pause で固める。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ActorState } from "./core/actor.ts";
import type { EngineSnapshot } from "./core/engine.ts";
import { docker, dockerOk, exec } from "./infra/docker.ts";
import { toSlash, type Infra } from "./infra/infra.ts";
import { formatClock, parseClock, type Scenario, type ScenarioEvent } from "./core/schema.ts";

export const CHECKPOINT_SCHEMA = 2;

export function runIdWithoutTrialSuffix(runId: string, trial: number | null, dir?: string | null): string {
  if (trial == null) return runId;
  const trialDir = `trial-${String(trial).padStart(2, "0")}`;
  const parts = dir ? dir.replace(/\\/g, "/").split("/") : [];
  const at = parts.lastIndexOf(trialDir);
  if (at > 0) return parts[at - 1];
  const suffix = `-t${String(trial).padStart(2, "0")}`;
  return runId.endsWith(suffix) ? runId.slice(0, -suffix.length) : runId;
}

// ---------------------------------------------------------------------------------------------
// 取る時の指定
export type CheckpointTrigger = { kind: "at"; at: string; at_ms: number } | { kind: "event"; event_id: string; when: "before" | "after" };
export interface CheckpointSpec {
  id: string;
  trigger: CheckpointTrigger;
}

/** --checkpoint-at 09:30[,10:00] と --checkpoint-on <event-id>[:before|:after]（既定は after = 発火のあと）を指定の並びにする。 */
export function parseCheckpointSpecs(at: string[] = [], on: string[] = []): CheckpointSpec[] {
  const specs: CheckpointSpec[] = [];
  for (const raw of at.flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean)) {
    const ms = parseClock(raw);
    specs.push({ id: `t-${raw.replace(":", "")}`, trigger: { kind: "at", at: raw, at_ms: ms } });
  }
  for (const raw of on.flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean)) {
    const m = /^([^:]+)(?::(before|after))?$/.exec(raw);
    if (!m) throw new Error(`--checkpoint-on の形が正しくありません: ${raw}（<event-id>[:before|:after]）`);
    const when = (m[2] ?? "after") as "before" | "after";
    specs.push({ id: `ev-${m[1]}-${when}`, trigger: { kind: "event", event_id: m[1], when } });
  }
  const seen = new Set<string>();
  for (const s of specs) {
    if (seen.has(s.id)) throw new Error(`Checkpoint の指定が重複しています: ${s.id}`);
    seen.add(s.id);
  }
  return specs;
}

/** 「いつ取るか」の進行管理。エンジンの atRest（世界が静止した瞬間）から呼ぶ。 */
export class CheckpointPlan {
  private taken = new Set<string>();
  private fired = new Set<string>();
  constructor(readonly specs: CheckpointSpec[]) {}

  noteFired(eventId: string): void {
    this.fired.add(eventId);
  }

  /** いま取るべきもの（まだ取っていないもの）。next は予定の先頭（無ければ null）。 */
  due(next: { at: number; kind: string; id: string } | null): CheckpointSpec[] {
    return this.specs.filter((s) => {
      if (this.taken.has(s.id)) return false;
      const t = s.trigger;
      if (t.kind === "at") return next === null || next.at >= t.at_ms;
      if (t.when === "before") return next?.kind === "event" && next.id === t.event_id;
      return this.fired.has(t.event_id);
    });
  }

  /** その Checkpoint の仮想時刻。at は指定の時刻、event は発火の時刻（after は今、before は次の予定の時刻）。 */
  virtualTime(spec: CheckpointSpec, now: number, next: { at: number } | null): number {
    const t = spec.trigger;
    if (t.kind === "at") return Math.max(t.at_ms, now);
    if (t.when === "before") return Math.max(now, next?.at ?? now);
    return now;
  }

  markTaken(id: string): void {
    this.taken.add(id);
  }
  get done(): boolean {
    return this.specs.every((s) => this.taken.has(s.id));
  }
  untaken(): CheckpointSpec[] {
    return this.specs.filter((s) => !this.taken.has(s.id));
  }
}

// ---------------------------------------------------------------------------------------------
// 世界の観測（ボリュームの中身を、動いているサービスを介さずに読む）。取った時と戻した直後に同じ関数で読み、突き合わせる。
export interface FileDigest {
  path: string;
  size: number;
  sha256: string;
}
export interface Observation {
  shared: FileDigest[];
  /** ボリュームごとの、全部のファイル（パスと中身）をまとめた sha256。 */
  volumes: Record<string, { files: number; sha256: string }>;
  mail_count: number | null;
}

// 端末のイメージの node で、読み取り専用で渡したボリュームを読む。SQLite は /tmp に写して開く（ボリュームには書かない）。
const OBSERVE_SRC = [
  'import { DatabaseSync } from "node:sqlite";',
  'import fs from "node:fs";',
  'import path from "node:path";',
  'import { createHash } from "node:crypto";',
  "const sha = (b) => createHash('sha256').update(b).digest('hex');",
  "const walk = (dir, base, out) => {",
  "  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {",
  "    const p = path.join(dir, e.name);",
  "    if (e.isDirectory()) walk(p, base, out);",
  "    else if (e.isFile()) {",
  "      const b = fs.readFileSync(p);",
  "      out.push({ path: '/' + path.relative(base, p).split(path.sep).join('/'), size: b.length, sha256: sha(b) });",
  "    }",
  "  }",
  "  out.sort((a, b) => (a.path < b.path ? -1 : 1));",
  "  return out;",
  "};",
  "const result = { shared: [], volumes: {}, mail_count: null };",
  "for (const key of fs.readdirSync('/obs')) {",
  "  const files = walk('/obs/' + key, '/obs/' + key, []);",
  "  if (key === 'shared') result.shared = files;",
  "  result.volumes[key] = { files: files.length, sha256: sha(files.map((f) => f.path + ' ' + f.sha256).join('\\n')) };",
  "}",
  "const db = '/obs/mailpit-data/mailpit.db';",
  "if (fs.existsSync(db)) {",
  "  fs.copyFileSync(db, '/tmp/mailpit.db');",
  "  if (fs.existsSync(db + '-wal')) fs.copyFileSync(db + '-wal', '/tmp/mailpit.db-wal');",
  "  const d = new DatabaseSync('/tmp/mailpit.db');",
  "  try { result.mail_count = d.prepare('select count(*) as n from mailbox').get().n; } catch {}",
  "  d.close();",
  "}",
  "console.log(JSON.stringify(result));",
].join("\n");

export async function observeVolumes(infra: Infra): Promise<{ observation: Observation; ms: number }> {
  const t0 = Date.now();
  const mounts = infra.volumeKeys().flatMap((k) => ["-v", `${infra.volumeName(k)}:/obs/${k}:ro`]);
  const r = await exec("docker", ["run", "--rm", "-i", "--user", "0", "--network", "none", "--entrypoint", "node", ...mounts, infra.workstationImage, "--no-warnings", "--input-type=module", "-"], {
    timeoutMs: 300_000,
    input: OBSERVE_SRC,
  });
  if (r.code !== 0) throw new Error(`世界の観測に失敗: ${(r.stderr || r.stdout).slice(-600)}`);
  const line = r.stdout.trim().split("\n").pop() ?? "{}";
  return { observation: JSON.parse(line) as Observation, ms: Date.now() - t0 };
}

export interface CheckItem {
  name: string;
  ok: boolean;
  detail: string;
}

function diffFiles(a: FileDigest[], b: FileDigest[]): string[] {
  const ma = new Map(a.map((f) => [f.path, f]));
  const mb = new Map(b.map((f) => [f.path, f]));
  const out: string[] = [];
  for (const [p, f] of ma) {
    const g = mb.get(p);
    if (!g) out.push(`${p}: 戻した側に無い`);
    else if (g.sha256 !== f.sha256) out.push(`${p}: 中身が違う`);
  }
  for (const p of mb.keys()) if (!ma.has(p)) out.push(`${p}: 戻した側にだけある`);
  return out;
}

/** 取った時の観測 a と、戻した後の観測 b を、項目ごとに突き合わせる。 */
export function compareObservations(a: Observation, b: Observation): CheckItem[] {
  const items: CheckItem[] = [];
  const add = (name: string, diffs: string[], okDetail: string) => items.push({ name, ok: diffs.length === 0, detail: diffs.length ? diffs.slice(0, 6).join(" / ") : okDetail });
  add("共有フォルダーのファイル（パス・sha256）", diffFiles(a.shared, b.shared), `${a.shared.length} 件が一致`);
  add("メールの件数", a.mail_count === b.mail_count ? [] : [`${a.mail_count} → ${b.mail_count}`], `${a.mail_count} 通`);
  for (const key of new Set([...Object.keys(a.volumes), ...Object.keys(b.volumes)])) {
    const x = a.volumes[key];
    const y = b.volumes[key];
    add(`ボリュームの中身: ${key}`, x && y && x.sha256 === y.sha256 ? [] : [x && y ? `${x.files} ファイル → ${y.files} ファイル（中身が違う）` : "片方にしか無い"], `${x?.files ?? 0} ファイルが一致`);
  }
  return items;
}

// ---------------------------------------------------------------------------------------------
// 保存の形
export interface BrowserState {
  open: boolean;
  url: string | null;
  storage_state: unknown;
}

export interface CheckpointState {
  actors: Record<string, ActorState>;
  heard: Record<string, { from: string; text: string }[]>;
  /** Run の開始時の共有フォルダーのファイル（「新しいファイル」の判定の基準。分岐でも元のまま）。 */
  baseline_files: string[];
  /** Run の開始時の共有フォルダーの中身（パス → sha256）。分岐の先でも、上書きの判定は元の始まりと比べる。 */
  shared_start?: Record<string, string>;
  browsers: Record<string, BrowserState>;
  parent_counters: { llm_calls: number; cost_usd: number; steps: number };
}

export interface CheckpointTimings {
  /** ブラウザーの状態を取った時間。 */
  state_ms: number;
  /** コンテナを固めている間（pause → unpause）。世界が止まっていた時間。 */
  frozen_ms: number;
  /** ボリュームの tar.gz を作った時間。 */
  volumes_ms: number;
  /** 取った時点のボリュームを読んで観測した時間。 */
  observe_ms: number;
  total_ms: number;
}

export interface CheckpointManifest {
  schema: number;
  id: string;
  trigger: CheckpointTrigger;
  parent: { run_id: string; trial: number | null; dir: string; world: string; scenario: string };
  virtual_t_ms: number;
  virtual_t: string;
  taken_at: string;
  engine: EngineSnapshot;
  fired_events: string[];
  pending_events: string[];
  images: { apps: Record<string, string>; workstation: string; desktop: string | null };
  /** 取った時のアプリの版（始めの版でないものだけ）。戻すときはこの版で立てる。 */
  app_versions: Record<string, string>;
  volumes: Record<string, { file: string; bytes: number; raw_kb: number | null; sha256: string }>;
  state_file: string;
  observed: Observation;
  actor_digests: Record<string, { sha256: string; steps: number; history: number; notes: number }>;
  timings: CheckpointTimings;
  sizes: { volumes_bytes: number; state_bytes: number; total_bytes: number };
}

export interface CaptureInput {
  infra: Infra;
  /** この Run のフォルダー（checkpoints/<id>/ をその下に作る）。 */
  outDir: string;
  /** 相対パスの基準（manifest に残す親の場所をここからの相対にする）。 */
  rootDir: string;
  spec: CheckpointSpec;
  vnow: number;
  engine: EngineSnapshot;
  actors: Record<string, ActorState>;
  heard: Record<string, { from: string; text: string }[]>;
  baselineFiles: string[];
  sharedStart: Record<string, string>;
  firedEvents: string[];
  pendingEvents: string[];
  wsIds: string[];
  parent: { run_id: string; trial: number | null; world: string; scenario: string };
  counters: { llm_calls: number; cost_usd: number; steps: number };
  /** 親の resolved_world.json / scenario.json を Checkpoint の中に写す（--from で World を指定しなくてよい）。 */
  resolvedWorldJson: string;
  scenarioJson: string;
  tokens: Record<string, string>;
}

const sha256Text = (s: string) => createHash("sha256").update(s).digest("hex");

export async function sha256File(p: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    fs.createReadStream(p)
      .on("data", (d) => h.update(d))
      .on("error", reject)
      .on("end", () => resolve(h.digest("hex")));
  });
}

export const actorDigest = (s: ActorState) => ({ sha256: sha256Text(JSON.stringify(s)), steps: s.steps, history: s.history.length, notes: s.notes.length });

/** 世界を固めて Checkpoint を書く。エンジンが静止していて、AI の代役の返事の待ちも無い所で呼ぶこと。 */
export async function captureCheckpoint(i: CaptureInput): Promise<CheckpointManifest> {
  const t0 = Date.now();
  const dir = path.join(i.outDir, "checkpoints", i.spec.id);
  fs.rmSync(dir, { recursive: true, force: true });
  const volDir = path.join(dir, "volumes");
  fs.mkdirSync(volDir, { recursive: true });

  // 1) ブラウザーの状態（cookie・localStorage・開いている URL）。動いているうちに RPC で取る
  const browsers: Record<string, BrowserState> = {};
  for (const ws of i.wsIds) {
    const r = await i.infra.rpc(ws).call("sys.browser_state", {}, 30_000);
    browsers[ws] = r.ok ? (r.result as BrowserState) : { open: false, url: null, storage_state: null };
  }
  const tState = Date.now();

  // 2) 固めてから、ボリュームを tar.gz にし、同じ中身を観測する
  const keys = i.infra.volumeKeys();
  const paused = await i.infra.pauseAll();
  const tFreeze = Date.now();
  let volumesMs = 0;
  let observeMs = 0;
  let observed: Observation;
  const raw: Record<string, number | null> = {};
  try {
    const mounts = keys.flatMap((k) => ["-v", `${i.infra.volumeName(k)}:/vol/${k}:ro`]);
    const script = ["set -e", ...keys.map((k) => `tar -C /vol/${k} --numeric-owner -cf - . | gzip -1 > /out/${k}.tar.gz`), ...keys.map((k) => `echo size ${k} $(du -sk /vol/${k} | cut -f1)`)].join("\n");
    const tv = Date.now();
    const r = await dockerOk(["run", "--rm", "--user", "0", "--network", "none", "--entrypoint", "sh", ...mounts, "-v", `${toSlash(volDir)}:/out`, i.infra.workstationImage, "-c", script], { timeoutMs: 600_000 });
    volumesMs = Date.now() - tv;
    for (const m of r.stdout.matchAll(/^size (\S+) (\d+)$/gm)) raw[m[1]] = Number(m[2]);
    const o = await observeVolumes(i.infra);
    observed = o.observation;
    observeMs = o.ms;
  } finally {
    await i.infra.unpauseAll(paused);
  }
  const frozenMs = Date.now() - tFreeze;

  const volumes: CheckpointManifest["volumes"] = {};
  let volBytes = 0;
  for (const k of keys) {
    const f = path.join(volDir, `${k}.tar.gz`);
    const bytes = fs.statSync(f).size;
    volBytes += bytes;
    volumes[k] = { file: `volumes/${k}.tar.gz`, bytes, raw_kb: raw[k] ?? null, sha256: await sha256File(f) };
  }

  // 3) Actor・エンジン・ブラウザーの状態。
  //    アプリのトークンは世界の中だけで通る使い捨て（メールの URL にも入っている）。戻すときに同じトークンで起こすので、別ファイルに分けて残す
  const state: CheckpointState = { actors: i.actors, heard: i.heard, baseline_files: i.baselineFiles, shared_start: i.sharedStart, browsers, parent_counters: i.counters };
  const stateText = JSON.stringify(state);
  fs.writeFileSync(path.join(dir, "state.json"), stateText);
  fs.writeFileSync(path.join(dir, "secret.json"), JSON.stringify({ tokens: i.tokens }));
  fs.writeFileSync(path.join(dir, "resolved_world.json"), i.resolvedWorldJson);
  fs.writeFileSync(path.join(dir, "scenario.json"), i.scenarioJson);
  const stateBytes = Buffer.byteLength(stateText);

  const rel = path.relative(i.rootDir, i.outDir);
  const manifest: CheckpointManifest = {
    schema: CHECKPOINT_SCHEMA,
    id: i.spec.id,
    trigger: i.spec.trigger,
    parent: { ...i.parent, run_id: runIdWithoutTrialSuffix(i.parent.run_id, i.parent.trial), dir: rel.startsWith("..") ? path.resolve(i.outDir) : toSlash(rel) },
    virtual_t_ms: i.vnow,
    virtual_t: formatClock(i.vnow),
    taken_at: new Date().toISOString(),
    engine: { ...i.engine, now: i.vnow },
    fired_events: [...i.firedEvents],
    pending_events: [...i.pendingEvents],
    images: { apps: i.infra.appImages(), workstation: i.infra.workstationImage, desktop: i.infra.hasDesktopWorkstation() ? i.infra.desktopWorkstationImage : null },
    app_versions: { ...i.infra.appVersions },
    volumes,
    state_file: "state.json",
    observed,
    actor_digests: Object.fromEntries(Object.entries(i.actors).map(([id, s]) => [id, actorDigest(s)])),
    timings: { state_ms: tState - t0, frozen_ms: frozenMs, volumes_ms: volumesMs, observe_ms: observeMs, total_ms: Date.now() - t0 },
    sizes: { volumes_bytes: volBytes, state_bytes: stateBytes, total_bytes: volBytes + stateBytes },
  };
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

// ---------------------------------------------------------------------------------------------
// 読み込み・戻す
export interface LoadedCheckpoint {
  dir: string;
  manifest: CheckpointManifest;
  stateText: string;
  resolvedWorldJson: string;
  scenarioJson: string;
  /** 取った世界のアプリのトークン（使い捨て。戻すときに同じ値で起こす）。 */
  tokens: Record<string, string>;
}

export function loadCheckpoint(dir: string): LoadedCheckpoint {
  const d = path.resolve(dir);
  const mf = path.join(d, "manifest.json");
  if (!fs.existsSync(mf)) throw new Error(`Checkpoint が見つからない: ${dir}（manifest.json が無い。<run>/<trial>/checkpoints/<id> を渡す）`);
  const manifest = JSON.parse(fs.readFileSync(mf, "utf8")) as CheckpointManifest;
  if (manifest.schema !== CHECKPOINT_SCHEMA) throw new Error(`Checkpoint の schema が違う: ${manifest.schema}（この版は ${CHECKPOINT_SCHEMA}）`);
  return {
    dir: d,
    manifest,
    stateText: fs.readFileSync(path.join(d, manifest.state_file), "utf8"),
    resolvedWorldJson: fs.readFileSync(path.join(d, "resolved_world.json"), "utf8"),
    scenarioJson: fs.readFileSync(path.join(d, "scenario.json"), "utf8"),
    tokens: (JSON.parse(fs.readFileSync(path.join(d, "secret.json"), "utf8")) as { tokens: Record<string, string> }).tokens,
  };
}

export function parseCheckpointState(cp: LoadedCheckpoint): CheckpointState {
  return JSON.parse(cp.stateText) as CheckpointState;
}

export interface RestoreResult {
  ms: number;
  bytes: number;
  integrity: CheckItem[];
}

/** tar.gz の sha256 を確かめてから、作っただけのボリュームへ中身を書く。infra.create() のあと、up() の前に呼ぶ。 */
export async function restoreVolumes(infra: Infra, cp: LoadedCheckpoint): Promise<RestoreResult> {
  const t0 = Date.now();
  const integrity: CheckItem[] = [];
  let bytes = 0;
  const keys = Object.keys(cp.manifest.volumes);
  for (const k of keys) {
    const v = cp.manifest.volumes[k];
    const f = path.join(cp.dir, v.file);
    const got = await sha256File(f);
    bytes += v.bytes;
    integrity.push({ name: `tar.gz の sha256: ${k}`, ok: got === v.sha256, detail: got === v.sha256 ? `${v.bytes} bytes` : `期待 ${v.sha256.slice(0, 12)} / 実際 ${got.slice(0, 12)}` });
  }
  if (integrity.some((c) => !c.ok)) throw new Error("Checkpoint の tar.gz が壊れている: " + integrity.filter((c) => !c.ok).map((c) => c.name).join(", "));
  const mounts = keys.flatMap((k) => ["-v", `${infra.volumeName(k)}:/vol/${k}`]);
  // 動いていた Chromium のプロファイルには、別のコンテナの持ち物を示すロック（SingletonLock など）が残る。戻した先で起動を邪魔するので外す
  const script = [
    "set -e",
    ...keys.map((k) => `tar -C /vol/${k} --numeric-owner -xzf /in/${k}.tar.gz`),
    ...keys.filter((k) => k.startsWith("home-")).map((k) => `find /vol/${k}/.chromium-profile -maxdepth 1 -name 'Singleton*' -exec rm -f {} + 2>/dev/null || true`),
  ].join("\n");
  await dockerOk(["run", "--rm", "--user", "0", "--network", "none", "--entrypoint", "sh", ...mounts, "-v", `${toSlash(path.join(cp.dir, "volumes"))}:/in:ro`, infra.workstationImage, "-c", script], { timeoutMs: 600_000 });
  return { ms: Date.now() - t0, bytes, integrity };
}

// ---------------------------------------------------------------------------------------------
// 分岐の Scenario: 「World@t を初期状態にして、Scenario の t 以降のイベントを流す」
export interface BranchEventPlan {
  /** 時刻で起きるイベント（at が t 以降で、親で発火していないもの）。 */
  timed: ScenarioEvent[];
  /** 条件で起きるイベント（親で発火していないもの）。 */
  pending: ScenarioEvent[];
  skipped: { id: string; reason: "already_fired_in_parent" | "before_branch_time" }[];
}

export function planBranchEvents(scenario: Scenario, m: Pick<CheckpointManifest, "virtual_t_ms" | "fired_events">): BranchEventPlan {
  const fired = new Set(m.fired_events);
  const plan: BranchEventPlan = { timed: [], pending: [], skipped: [] };
  for (const e of scenario.events) {
    if (fired.has(e.id)) {
      plan.skipped.push({ id: e.id, reason: "already_fired_in_parent" });
      continue;
    }
    if (e.at === undefined) {
      plan.pending.push(e);
      continue;
    }
    if (parseClock(e.at) < m.virtual_t_ms) {
      plan.skipped.push({ id: e.id, reason: "before_branch_time" });
      continue;
    }
    plan.timed.push(e);
  }
  return plan;
}

/** 戻した後の Actor の状態を、取った時の状態と突き合わせる（import → export が同じか）。 */
export function compareActorStates(saved: CheckpointManifest["actor_digests"], restored: Record<string, ActorState>): CheckItem[] {
  return Object.keys(saved).map((id) => {
    const a = saved[id];
    const b = restored[id] ? actorDigest(restored[id]) : null;
    const ok = Boolean(b && a.sha256 === b.sha256);
    return { name: `Actor の記憶と状態: ${id}`, ok, detail: ok ? `手 ${a.steps}・履歴 ${a.history}・メモ ${a.notes}（sha256 ${a.sha256.slice(0, 12)}）` : "取った時と戻した後で違う" };
  });
}

/** 戻した後のエンジンの予定（仮想時計・各 Actor の次に動ける時刻と待ちの種類）を、取った時と突き合わせる。 */
export function compareEngine(saved: EngineSnapshot, restored: EngineSnapshot): CheckItem[] {
  const out: CheckItem[] = [];
  out.push({ name: "仮想時計", ok: saved.now === restored.now, detail: `${formatClock(saved.now)} → ${formatClock(restored.now)}` });
  for (const id of Object.keys(saved.actors)) {
    const a = saved.actors[id];
    const b = restored.actors[id];
    const ok = Boolean(b && a.next_at === b.next_at && a.idle === b.idle && a.interruptible === b.interruptible && a.acting === b.acting && a.booked === b.booked);
    out.push({ name: `次に動ける時刻と待ち: ${id}`, ok, detail: ok ? `${a.idle ? "idle" : a.next_at === null ? "-" : formatClock(a.next_at)}${a.interruptible ? "（待ち）" : ""}` : `${JSON.stringify(a)} → ${JSON.stringify(b)}` });
  }
  return out;
}

export async function listProjectVolumes(project: string): Promise<string[]> {
  const r = await docker(["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${project}`]);
  return r.stdout.split(/\s+/).filter(Boolean);
}
