// 再現した課題から Playwright の自動テストを作る。テストは「直ったら成功、直る前は失敗」の向きで、
// まっさらな世界の直す前の版で走らせ、期待の確かめで失敗したものだけを採用する。
// 開く先は環境変数 APP_URL だけなので、採用したテストはアプリのリポジトリにそのまま置いて流せる。
// アプリごとの違い（世界の初期状態の説明・テストを書くときの注意）は、部品（src/parts/）が持つ。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withBudget, type CostBudget } from "./core/budget.ts";
import type { RunHandle } from "./core/environment.ts";
import type { Cluster, Finding, RunJudgement, TrialJudgement } from "./core/judge.ts";
import type { LlmProvider, LlmResult } from "./core/llm.ts";
import { occurrenceText } from "./core/human.ts";
import type { WorldParts } from "./core/parts.ts";
import type { ActorStepRecord, FactBase } from "./core/records.ts";
import { maskSecrets, RunLog } from "./core/records.ts";
import { LimitsSchema, parseClock, type Scenario, type ScenarioEvent, type World } from "./core/schema.ts";
import { trialDir } from "./handoff.ts";
import { DockerEnvironment, DOCKER_EVENT_KINDS } from "./infra/docker-env.ts";
import { docker, dockerOk } from "./infra/docker.ts";
import { findRoot, Infra, toSlash } from "./infra/infra.ts";
import { createProvider } from "./llm/index.ts";
import type { ResolvedWorld } from "./load.ts";
import { defaultParts } from "./parts/index.ts";
import { fsStore } from "./store-fs.ts";

/** 期待の確かめ（直ったら成り立つこと）に付ける言葉。採用の条件は、この確かめで失敗すること。 */
export const EXPECT_MARK = "期待: ";

/** adopted: 直す前の版で期待の確かめに失敗した。rejected: 条件に合わない。written: 書いただけで走らせていない。 */
export type SpecStatus = "adopted" | "rejected" | "written" | "error";

export interface SpecAttempt {
  /** Playwright の結果（passed / failed / timedOut …）。書けなかったときは error。 */
  status: string;
  duration_ms: number;
  reason?: string;
  error?: string;
}

export interface SpecResult {
  cluster: string;
  title: string;
  rate: number;
  k: number;
  n: number;
  /** run フォルダーからの相対パス。採用は specs/<id>.spec.ts、不採用は specs/rejected/<id>.spec.ts。 */
  file: string;
  /** テストが開くアプリ（World の service の id）。APP_URL にはこのアプリの入口を渡す。 */
  app: string;
  status: SpecStatus;
  /** 不採用の理由。 */
  reason?: string;
  /** 直す前の版で失敗した期待（採用したテストだけ）。 */
  expected: string[];
  /** テストを流す前に、アプリがなっていてほしい状態。 */
  setup: string[];
  /** その状態を作るために起こした、Scenario の出来事の id。 */
  events: string[];
  attempts: SpecAttempt[];
  duration_ms: number;
  error?: string;
}

export interface SpecsReport {
  run_dir: string;
  image: string;
  model: string;
  provider?: string;
  min_k: number;
  convention: string;
  specs: SpecResult[];
  skipped_clusters: { cluster: string; title: string; reason: string }[];
  llm: { calls: number; cost_usd: number; input_tokens: number; output_tokens: number; wall_ms: number };
}

export const SPEC_CONVENTION = "直ったら成功する自動テスト。adopted = 直す前の版で、期待の確かめに失敗することを確かめた / rejected = その条件に合わない。";

const readJsonl = <T>(f: string): T[] => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T) : []);
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "\n…（省略）" : s);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

function confirmedAppUxMembers(j: RunJudgement, c: Cluster): { trial: number; index: number }[] {
  if (c.cause !== "app_ux") return c.members;
  return c.members.filter((m) => {
    const t = j.trials.find((x) => x.trial === m.trial);
    return t?.findings[m.index]?.visual_check?.result === "human_reproducible";
  });
}

/** テストにする課題の選び方: ソフトの側の課題（app_ux と system_error）で、k が min_k 以上。app_ux は画面を見る人でも起きると確かめたものだけ。 */
export function pickClusters(j: RunJudgement, minK?: number, max = 3): { picked: Cluster[]; skipped: SpecsReport["skipped_clusters"]; minK: number } {
  const need = minK ?? (j.n >= 2 ? Math.max(2, Math.ceil(j.n / 2)) : 1);
  const picked: Cluster[] = [];
  const skipped: SpecsReport["skipped_clusters"] = [];
  for (const c of j.clusters) {
    if (c.cause !== "app_ux" && c.cause !== "system_error") skipped.push({ cluster: c.id, title: c.title, reason: `${c.cause}（ソフトの側の摩擦ではない）` });
    else if (c.k < need) skipped.push({ cluster: c.id, title: c.title, reason: `再現 ${c.k}/${c.n} が ${need} 未満` });
    else if (!confirmedAppUxMembers(j, c).length) skipped.push({ cluster: c.id, title: c.title, reason: "画面を見る人でも起きると確かめられなかった app_ux" });
    else if (picked.length >= max) skipped.push({ cluster: c.id, title: c.title, reason: `上限 ${max} 件を超えた` });
    else picked.push(c);
  }
  return { picked, skipped, minK: need };
}

/** テストに書かれた期待の確かめの文（失敗したのが先頭の 1 つでも、直った版で成り立つべきものは全部）。 */
export function expectationsIn(code: string): string[] {
  const found = [...code.matchAll(new RegExp(`(["'\`])${EXPECT_MARK}(.*?)\\1`, "g"))].map((m) => m[2].replace(/\$\{[^}]*\}/g, "…").trim());
  return [...new Set(found)];
}

/** 直す前の版で走らせた結果から、テストを採用するかを決める。 */
export function judgeBeforeFix(pw: { status: string; error?: string }): { adopt: boolean; reason: string; expected: string[] } {
  const no = (reason: string) => ({ adopt: false, reason, expected: [] });
  const error = pw.error ?? "";
  if (pw.status === "passed") return no("直す前の版で通った（期待していることが、直さなくても成り立つ）");
  if (pw.status === "timedOut") return no("時間切れで、期待の確かめまで進めなかった");
  if (pw.status !== "failed") return no(`テストを走らせられなかった（${pw.status}）`);
  const expected = [...error.matchAll(new RegExp(`^(?:Error: )?(${EXPECT_MARK}.*)$`, "gm"))].map((m) => m[1].slice(EXPECT_MARK.length).trim());
  if (!expected.length) return no("期待の確かめより前で失敗した（操作か前提の確かめの失敗）");
  if (/element\(s\) not found|strict mode violation|resolved to \d+ elements/i.test(error)) return no("期待の確かめの対象の要素が見つからない（または 1 つに決まらない）。直っていないこととは区別できない");
  return { adopt: true, reason: "直す前の版で、期待の確かめに失敗した", expected };
}

const SPEC_SYSTEM = `あなたは Web アプリの E2E テストを書く技術者です。利用者が実際に引っかかった課題の記録から、
「直ったら成功する」Playwright のテスト（TypeScript、@playwright/test）を 1 本書きます。
今の版（直す前）で走らせると期待の確かめで失敗し、課題を直した版で走らせると成功するテストです。

きまり:
- import は \`import { test, expect } from "@playwright/test";\` だけ。
- 最初に \`await page.goto(process.env.APP_URL!);\` で開く（URL・ホスト名・トークンを書き込まない）。別の画面へは、画面のリンクやボタンで移る（記録で利用者が URL を直接開いた場合だけ \`new URL("/path", process.env.APP_URL!).toString()\` を使ってよい）。
- 要素は getByRole / getByLabel / getByText / getByPlaceholder で、画面の文字（アクセシビリティの名前）を使って指す。記録の ref=e12 のような番号は使わない（毎回変わる）。
- 利用者がしたのと同じ操作をする。アプリの内部の API を呼ばない。
- 記録の select（一覧から選ぶ）は、同じ欄を指して selectOption({ label: "選んだ項目" }) にする。
- 期待の確かめ（直ったら成り立つこと）には、expect の 2 つ目の引数に「${EXPECT_MARK}」で始まる日本語の 1 文を付ける。例: \`await expect(page.getByRole("list"), "${EXPECT_MARK}削除した項目は一覧に残らない").not.toContainText("見本の項目");\`
- 操作の途中の前提の確かめ（画面が出た、など）には「${EXPECT_MARK}」を付けない。
- 期待の確かめの対象は、直す前の版の画面にもある要素にする（画面の入れ物・知らせの欄・入力欄など）。直した後にだけ現れる文や要素を toBeVisible で待たない。直す前に「要素が見つからない」で失敗するテストは採用されない。
- 直し方を決めつけない。文言の一字一句・色の値・HTML の作りではなく、利用者にとっての結果を確かめる（例: 選んだ絞り込みが画面を戻った後も効いている、削除した項目が残らない）。
- expect.soft・test.only・test.fail・test.skip・test.fixme は使わない。
- 待つのは expect の自動の待ちに任せる。長くても 30 秒まで。操作の後に画面が読み込み直されるとは限らないので、load などの出来事を待たない。
- test は 1 本。名前は、課題を 1 文で。
- 答えは \`\`\`ts のコードの塊 1 つだけ。この記録ではテストで確かめようが無いときは、コードの代わりに「作れない: 理由」の 1 行だけを返す。`;

/** 書かれたテストを取り出し、きまりを検査する。 */
export function extractSpec(text: string, serviceIds: readonly string[] = []): { code: string } | { problem: string; unwritable?: boolean } {
  const no = /^\s*作れない[:：]\s*(.+)$/m.exec(text);
  if (no && !text.includes("```")) return { problem: `テストを書けないという答え: ${oneLine(no[1]).slice(0, 300)}`, unwritable: true };
  const m = /```(?:ts|typescript)?\s*\n([\s\S]*?)```/.exec(text);
  const code = (m ? m[1] : text).trim();
  const problems: string[] = [];
  if ((code.match(/(^|[^.\w])test\s*\(/g) ?? []).length !== 1) problems.push("test( が 1 つでない");
  if (!/process\.env\.APP_URL/.test(code)) problems.push("process.env.APP_URL を開いていない");
  if (!code.includes(EXPECT_MARK)) problems.push(`「${EXPECT_MARK}」で始まる期待の確かめが無い`);
  if (/token=/.test(code) || serviceIds.some((id) => new RegExp(`https?://${id.replace(/[^\w-]/g, "")}\\b`).test(code))) problems.push("URL やトークンを書き込んでいる");
  if (/expect\s*\.\s*soft|test\s*\.\s*(only|fail|skip|fixme)\b/.test(code)) problems.push("expect.soft・test.only・fail・skip・fixme は使えない");
  if ([...code.matchAll(/\bfrom\s+["']([^"']+)["']|\b(?:require|import)\s*\(\s*["']([^"']+)["']/g)].some((x) => (x[1] ?? x[2]) !== "@playwright/test")) problems.push("@playwright/test のほかを読み込んでいる");
  return problems.length ? { problem: `きまりに合わない: ${problems.join("、")}` } : { code: code + "\n" };
}

function stepBlock(dir: string, s: ActorStepRecord, withSnapshot: boolean): string {
  const snap = withSnapshot && s.snapshot && fs.existsSync(path.join(dir, s.snapshot)) ? fs.readFileSync(path.join(dir, s.snapshot), "utf8") : null;
  return [
    `### 手 #${s.step}（${(s as { tc?: string }).tc ?? ""}・${s.actor}）`,
    `操作: ${JSON.stringify(s.action)}`,
    `結果: ${clip(s.result, 600)}`,
    snap ? `この手の後の画面（アクセシビリティのスナップショット）:\n${clip(snap, 5000)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** スナップショット（題・URL・画面の文字）の URL が指すサービス。 */
function snapshotHost(dir: string, s: ActorStepRecord): string | null {
  if (!s.snapshot || !fs.existsSync(path.join(dir, s.snapshot))) return null;
  const url = fs.readFileSync(path.join(dir, s.snapshot), "utf8").split("\n")[1] ?? "";
  try {
    return new URL(url.trim()).hostname;
  } catch {
    return null;
  }
}

/** 課題が起きたアプリ: 課題の手（無ければ、その前の手）の画面の URL が指す、アプリのサービス。 */
export function targetApp(world: World, parts: WorldParts, dir: string, f: Pick<Finding, "actor" | "steps">, steps: ActorStepRecord[]): string | null {
  const apps = Object.entries(world.infrastructure.services).filter(([, s]) => parts.services.get(s.kind)?.describe).map(([id]) => id);
  const last = f.steps.length ? Math.max(...f.steps) : Infinity;
  const mine = steps.filter((s) => (!f.actor || s.actor === f.actor) && s.step <= last);
  const order = [...mine.filter((s) => f.steps.includes(s.step)).reverse(), ...[...mine].reverse()];
  for (const s of order) {
    const host = snapshotHost(dir, s);
    if (host && apps.includes(host)) return host;
  }
  return apps.length === 1 ? apps[0] : null;
}

/** テストの前にそろえる出来事: この環境が起こせる種類で、課題の手までに起きたもの。 */
function setupEvents(scenario: Scenario, facts: FactBase[], until: number): ScenarioEvent[] {
  const fired = new Set(facts.filter((x) => x.type === "event_fired" && x.t <= until).map((x) => x.event_id as string));
  return scenario.events.filter((e) => fired.has(e.id) && DOCKER_EVENT_KINDS.has(e.action.kind));
}

function specPrompt(input: { c: Cluster; f: Finding; dir: string; steps: ActorStepRecord[]; facts: FactBase[]; setup: string[]; notes: string[] }): string {
  const { c, f, dir, steps, facts } = input;
  const last = f.steps.length ? Math.max(...f.steps) : Infinity;
  const mine = steps.filter((s) => (!f.actor || s.actor === f.actor) && s.step <= last);
  // 最初の画面と、課題の手の前後は画面の文字も見せる。間の手は操作と結果だけ
  const full = new Set([mine.find((s) => s.snapshot)?.step, ...f.steps, ...mine.filter((s) => s.step < Math.min(...(f.steps.length ? f.steps : [Infinity]))).slice(-2).map((s) => s.step)]);
  const ev = facts.filter((x) => f.evidence.facts.includes(x.id!)).map((x) => JSON.stringify(x));
  return maskSecrets(`## 課題（${c.id}、${c.n} 回中 ${c.k} 回で起きた）
題: ${c.title}
分類: ${c.cause} / ${c.severity}
起きたこと: ${f.observed}
本人の受け取り方（主観）: ${f.actor_view}
失ったもの: ${f.impact}

## 根拠の事実
${ev.join("\n") || "（なし）"}

## 世界の初期状態（テストを始めるときのアプリ）
${input.setup.length ? input.setup.join("\n") : "アプリを起動したばかりで、何も入力していない。"}
${input.notes.length ? `\n## このアプリのテストを書くときの注意\n${input.notes.map((n) => `- ${n}`).join("\n")}\n` : ""}
## この人がアプリでした操作（起きた順。テストはこの操作をなぞる）
${mine.map((s) => stepBlock(dir, s, full.has(s.step))).join("\n\n")}

この課題が直ったら成功するテストを書いてください。`);
}

export async function specRunnerImage(log: (m: string) => void = () => {}): Promise<string> {
  const dir = path.join(findRoot(), "docker");
  const h = createHash("sha256");
  for (const f of ["specrunner.Dockerfile", "specrunner.config.mjs"]) h.update(fs.readFileSync(path.join(dir, f)));
  const image = `worldsim/specrunner:${h.digest("hex").slice(0, 12)}`;
  if ((await docker(["image", "inspect", image])).code !== 0) {
    log(`自動テストを走らせるイメージをビルド: ${image}`);
    await dockerOk(["build", "-f", path.join(dir, "specrunner.Dockerfile"), "-t", image, dir], { timeoutMs: 900_000 });
  }
  return image;
}

export interface PwResult {
  status: string;
  duration_ms: number;
  error?: string;
  /** 失敗した時点の画面（Playwright の error-context）。 */
  context?: string;
}

export interface SpecRunInput {
  rw: ResolvedWorld;
  scenario: Scenario;
  /** テストの前に起こす出来事。 */
  events: ScenarioEvent[];
  specFile: string;
  /** APP_URL にするサービスの id。 */
  app: string;
  runId: string;
  workDir: string;
  log?: (m: string) => void;
}

/** まっさらな世界を立て、前提の出来事を起こしてから、テストを 1 本走らせる。 */
export async function runSpecInFreshWorld(o: SpecRunInput): Promise<PwResult> {
  const say = o.log ?? (() => {});
  const image = await specRunnerImage(say);
  fs.rmSync(o.workDir, { recursive: true, force: true });
  fs.mkdirSync(o.workDir, { recursive: true });
  const infra = new Infra(o.rw, o.runId, o.workDir);
  const store = fsStore(o.workDir);
  // AI の代役は決まった返事（LLM は呼ばない）。人物は動かさず、出来事を起こすだけ
  const env = new DockerEnvironment({ rw: o.rw, infra, store, outDir: o.workDir, relayLlm: null });
  const startMs = parseClock(o.scenario.start);
  const run: RunHandle = {
    runId: o.runId,
    trial: null,
    world: o.rw.world,
    scenario: o.scenario,
    startMs,
    log: new RunLog(store),
    counters: { llmCalls: 0, costUsd: 0, step: 0, llmWallMs: 0 },
    limits: LimitsSchema.parse({ max_cost_usd: 0 }),
    actors: [],
    now: () => startMs,
    wake: () => {},
    isWaiting: () => false,
    passTo: async () => {},
    snapshot: () => {
      throw new Error("テストの世界では控えを取らない");
    },
    say,
  };
  try {
    await env.start(run);
    await env.attach(run);
    for (const e of o.events) {
      const r = await env.fire(e, run);
      if (!r.ok) throw new Error(`前提の出来事 ${e.id} を起こせない: ${r.error ?? "失敗"}`);
    }
    await env.settle();
    const url = env.serviceUrls()[o.app];
    if (!url) throw new Error(`アプリ ${o.app} の URL が無い`);
    const outDir = path.join(o.workDir, "out");
    fs.mkdirSync(outDir, { recursive: true });
    const base = path.basename(o.specFile);
    const r = await docker(
      [
        "run", "--rm",
        "--name", `${infra.project}-specrunner`,
        "--network", `${infra.project}_world`,
        "-e", `APP_URL=${url}`,
        "-e", "PLAYWRIGHT_JSON_OUTPUT_NAME=/out/results.json",
        "-v", `${toSlash(path.resolve(o.specFile))}:/opt/specs/tests/${base}:ro`,
        "-v", `${toSlash(path.resolve(outDir))}:/out`,
        image,
        "npx", "playwright", "test",
      ],
      { timeoutMs: 300_000 },
    );
    fs.writeFileSync(path.join(outDir, "stdout.txt"), maskSecrets(r.stdout + "\n" + r.stderr));
    return { ...parsePwJson(path.join(outDir, "results.json"), r.stdout + r.stderr), context: errorContext(path.join(outDir, "artifacts")) };
  } finally {
    await env.stop().catch((e) => say(`片付けに失敗: ${(e as Error).message}`));
    for (const sub of ["seed", "compose.yaml"]) fs.rmSync(path.join(o.workDir, sub), { recursive: true, force: true });
  }
}

function errorContext(dir: string): string | undefined {
  if (!fs.existsSync(dir)) return undefined;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    const found = e.isDirectory() ? errorContext(p) : e.name === "error-context.md" ? maskSecrets(fs.readFileSync(p, "utf8")) : undefined;
    if (found) return found;
  }
  return undefined;
}

export function parsePwJson(file: string, fallback = ""): PwResult {
  if (!fs.existsSync(file)) return { status: "error", duration_ms: 0, error: maskSecrets(fallback.slice(-1500)) };
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  const tests: any[] = [];
  const walk = (s: any) => {
    for (const sp of s.specs ?? []) for (const t of sp.tests ?? []) tests.push(t);
    for (const c of s.suites ?? []) walk(c);
  };
  for (const s of j.suites ?? []) walk(s);
  const res = tests.flatMap((t) => t.results ?? []);
  if (!res.length) return { status: "error", duration_ms: 0, error: maskSecrets(JSON.stringify(j.errors ?? []).slice(0, 1500) || fallback.slice(-1500)) };
  const last = res[res.length - 1];
  const err = (last.errors ?? [last.error]).filter(Boolean).map((e: any) => e.message ?? String(e)).join("\n");
  return { status: last.status, duration_ms: last.duration ?? 0, error: err ? maskSecrets(err.replace(/\u001b\[[0-9;]*m/g, "")).slice(0, 2000) : undefined };
}

function header(res: SpecResult, c: Cluster): string {
  return [
    `// ${res.cluster}: ${oneLine(res.title)} — ${occurrenceText(c)}で起きた`,
    "// 直ったら成功し、直る前は失敗するテスト。",
    `// 流し方: APP_URL=<${res.app} の入口の URL> npx playwright test ${res.cluster}.spec.ts`,
    ...res.setup.map((s) => `// 前提: ${oneLine(s)}`),
    "",
  ].join("\n");
}

export interface SpecsOptions {
  llm?: LlmProvider;
  model?: string;
  minK?: number;
  max?: number;
  /** 書き直しの回数の上限。 */
  repair?: number;
  run?: boolean;
  budget?: CostBudget;
  /** テストを走らせる口（省くと、まっさらな世界を立てて走らせる）。 */
  runTest?: (input: SpecRunInput) => Promise<PwResult>;
  log?: (m: string) => void;
}

/** 課題のまとまりから自動テストを作り、直す前の版で失敗することを確かめて、<run>/specs/results.json に書く。 */
export async function generateAndRunSpecs(runDir: string, j: RunJudgement, opts: SpecsOptions = {}): Promise<SpecsReport> {
  const say = opts.log ?? ((m: string) => console.error(m));
  const model = opts.model ?? process.env.WORLDSIM_SPEC_MODEL ?? "sonnet";
  const usage = { calls: 0, cost_usd: 0, input_tokens: 0, output_tokens: 0, wall_ms: 0 };
  const add = (r: LlmResult) => {
    usage.calls++;
    usage.cost_usd += r.costUsd;
    usage.input_tokens += r.usage.inputTokens + r.usage.cacheCreationTokens + r.usage.cacheReadTokens;
    usage.output_tokens += r.usage.outputTokens;
    usage.wall_ms += r.wallMs;
  };
  const specsDir = path.join(runDir, "specs");
  fs.mkdirSync(path.join(specsDir, "rejected"), { recursive: true });
  const { picked, skipped, minK } = pickClusters(j, opts.minK, opts.max ?? 3);
  const provider = opts.llm ?? (picked.length ? createProvider({ model, profile: "isolated", timeoutMs: 600_000 }) : null);
  // 上限に達したら投げる
  const llm = provider && withBudget(provider, opts.budget, { throws: true });
  const runTest = opts.runTest ?? runSpecInFreshWorld;
  const parts = defaultParts();
  const runId = path.basename(path.resolve(runDir));
  const out: SpecResult[] = [];
  let image = "";
  for (const c of picked) {
    const m = confirmedAppUxMembers(j, c)[0] ?? c.members[0];
    const tj: TrialJudgement | undefined = j.trials.find((t) => t.trial === m.trial);
    const f = tj?.findings[m.index];
    const res: SpecResult = { cluster: c.id, title: c.title, rate: c.rate, k: c.k, n: c.n, file: `specs/${c.id}.spec.ts`, app: "", status: "error", expected: [], setup: [], events: [], attempts: [], duration_ms: 0 };
    out.push(res);
    const adopted = path.join(specsDir, `${c.id}.spec.ts`);
    const draft = path.join(specsDir, "rejected", `${c.id}.spec.ts`);
    fs.rmSync(adopted, { force: true });
    fs.rmSync(draft, { force: true });
    if (!tj || !f) {
      res.error = "代表の摩擦が見つからない";
      continue;
    }
    const dir = trialDir(runDir, tj.dir);
    const rw = JSON.parse(fs.readFileSync(path.join(dir, "resolved_world.json"), "utf8")) as ResolvedWorld;
    const scenario = JSON.parse(fs.readFileSync(path.join(dir, "scenario.json"), "utf8")) as Scenario;
    const steps = readJsonl<ActorStepRecord>(path.join(dir, "actors.jsonl"));
    const facts = readJsonl<FactBase>(path.join(dir, "facts.jsonl"));
    const app = targetApp(rw.world, parts, dir, f, steps);
    if (!app) {
      res.error = "ブラウザーで使うアプリの画面でのつまずきではないので、テストを作らない";
      continue;
    }
    res.app = app;
    const last = steps.filter((s) => f.steps.includes(s.step)).reduce((t, s) => Math.max(t, s.t), 0);
    const events = setupEvents(scenario, facts, last || Number.MAX_SAFE_INTEGER);
    res.events = events.map((e) => e.id);
    res.setup = events.flatMap((e) => parts.events.get(e.action.kind)?.stateText?.(e.action as never) ?? []);
    const notes = parts.services.get(rw.world.infrastructure.services[app].kind)?.testNotes ?? [];
    const prompt = specPrompt({ c, f, dir, steps, facts, setup: res.setup, notes });
    let messages = prompt;
    for (let attempt = 0; attempt <= (opts.repair ?? 2); attempt++) {
      say(`[spec] ${c.id} を書いている（${attempt + 1} 回目）`);
      const r = await llm!.complete({ actorId: "spec", system: SPEC_SYSTEM, prompt: messages });
      add(r);
      const written = extractSpec(r.text, Object.keys(rw.world.infrastructure.services));
      if ("problem" in written) {
        res.status = "rejected";
        res.reason = r.error ? `AI の呼び出しに失敗: ${oneLine(r.error).slice(0, 300)}` : written.problem;
        res.attempts.push({ status: "error", duration_ms: 0, reason: res.reason });
        if (written.unwritable) break;
        messages = `${prompt}\n\n（前の答えは使えませんでした。${res.reason}）`;
        continue;
      }
      const code = header(res, c) + written.code;
      if (opts.run === false) {
        fs.writeFileSync(adopted, code);
        res.status = "written";
        break;
      }
      // 採用と決まるまでは rejected/ に置く
      fs.writeFileSync(draft, code);
      say(`[spec] ${c.id} を直す前の版で走らせる（まっさらな世界）`);
      let pw: PwResult;
      try {
        pw = await runTest({ rw, scenario, events, specFile: draft, app, runId: `${runId}-spec-${c.id}`, workDir: path.join(specsDir, `world-${c.id}`), log: say });
        if (!opts.runTest) image = await specRunnerImage();
      } catch (e) {
        res.status = "error";
        res.error = maskSecrets((e as Error).message ?? String(e)).slice(0, 1500);
        say(`[spec] ${c.id}: ${res.error}`);
        break;
      }
      const v = judgeBeforeFix(pw);
      res.attempts.push({ status: pw.status, duration_ms: pw.duration_ms, reason: v.reason, ...(pw.error ? { error: pw.error } : {}) });
      res.duration_ms = pw.duration_ms;
      res.error = pw.error;
      res.status = v.adopt ? "adopted" : "rejected";
      res.reason = v.adopt ? undefined : v.reason;
      res.expected = v.adopt ? expectationsIn(written.code) : [];
      say(`[spec] ${c.id}: ${res.status}（${v.reason}）`);
      if (v.adopt) {
        fs.renameSync(draft, adopted);
        break;
      }
      messages = `${prompt}\n\n## 前に書いたテスト\n\`\`\`ts\n${written.code}\`\`\`\n\n## 直す前の版で走らせた結果（${pw.status}）。採用できない: ${v.reason}\n${clip(pw.error ?? "", 2000)}${pw.context ? `\n\n## 失敗した時点の画面\n${clip(pw.context, 4000)}` : ""}\n\n直したテストを返してください。確かめたい期待は、課題に合わせたままにしてください（通る・失敗するためだけに弱めない）。`;
    }
    if (res.status === "rejected") res.file = `specs/rejected/${c.id}.spec.ts`;
  }
  llm?.dispose?.();
  usage.cost_usd = Math.round(usage.cost_usd * 1e5) / 1e5;
  const report: SpecsReport = { run_dir: path.resolve(runDir), image, model, provider: llm?.name, min_k: minK, convention: SPEC_CONVENTION, specs: out, skipped_clusters: skipped, llm: usage };
  fs.writeFileSync(path.join(specsDir, "results.json"), JSON.stringify(report, null, 2));
  return report;
}
