// 再現率の高い摩擦から Playwright の spec を作り、まっさらな世界の Pleiad に向けて実際に走らせる（Phase 1 §2 analyze）。
// spec は「摩擦の再現テスト」: 摩擦が起きることを確かめる。passed = 摩擦が再現した、failed = 再現しなかった（か spec の誤り）。
// 直したあとに同じ spec を走らせると failed になる（＝直った）、という使い方を想定する。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withBudget, type CostBudget } from "./core/budget.ts";
import type { ActorStepRecord, FactBase } from "./core/records.ts";
import { maskSecrets } from "./core/records.ts";
import type { Cluster, Finding, RunJudgement, TrialJudgement } from "./core/judge.ts";
import { findRoot, Infra, toSlash } from "./infra/infra.ts";
import { docker, dockerOk } from "./infra/docker.ts";
import type { ResolvedWorld } from "./load.ts";
import type { Scenario } from "./core/schema.ts";
import type { PleiadConfigAction } from "./parts/pleiad.ts";
import { AiRelay, cannedReply } from "./standin.ts";
import { createProvider } from "./llm/index.ts";
import type { LlmProvider, LlmResult } from "./llm/types.ts";

export interface SpecResult {
  cluster: string;
  title: string;
  rate: number;
  k: number;
  n: number;
  file: string;
  /** 作り直した回数を含む試し（最後のものが採用）。 */
  attempts: { status: string; duration_ms: number; error?: string }[];
  status: "passed" | "failed" | "timedOut" | "skipped" | "not_run" | "error";
  /** passed = 摩擦が再現した。 */
  reproduced: boolean;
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

const readJsonl = <T>(f: string): T[] => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T) : []);
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "\n…（省略）" : s);

function confirmedAppUxMembers(j: RunJudgement, c: Cluster): { trial: number; index: number }[] {
  if (c.cause !== "app_ux") return c.members;
  return c.members.filter((m) => {
    const t = j.trials.find((x) => x.trial === m.trial);
    return t?.findings[m.index]?.visual_check?.result === "human_reproducible";
  });
}

/** spec にする摩擦の選び方: ソフトの側の摩擦（app_ux と system_error）で、k が min_k 以上。app_ux は画面を見る人でも起きると確かめたものだけ。 */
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

const SPEC_SYSTEM = `あなたは Web アプリの E2E テストを書く技術者です。利用者が実際に引っかかった「摩擦」の記録から、
その摩擦がまっさらな環境でも起きることを確かめる Playwright のテスト（TypeScript、@playwright/test）を 1 本書きます。

きまり:
- import は \`import { test, expect } from "@playwright/test";\` だけ。
- 最初に \`await page.goto(process.env.PLEIAD_URL!);\` で開く（URL やトークンを書き込まない）。
- 要素は getByRole / getByText / getByPlaceholder / getByLabel で、画面の文字（アクセシビリティの名前）を使って指す。記録の ref=e12 のような番号は使わない（毎回変わる）。
- テストは「摩擦が起きる」ことを確かめる。摩擦が起きれば成功（passed）、起きなければ失敗になるように expect を書く。
- 利用者がしたのと同じ操作で再現する。記録に無い近道（URL の直打ち・内部の API）を使わない。
- AI の返事は数秒で届く。待つのは expect の自動の待ち（toBeVisible など）か、長くても 30 秒まで。
- test の名前は「再現: 」で始める。先頭にコメントで、どの摩擦か・何を確かめるかを書く。
- 答えは \`\`\`ts のコードの塊 1 つだけ。`;

function stepBlock(dir: string, s: ActorStepRecord): string {
  const snap = s.snapshot && fs.existsSync(path.join(dir, s.snapshot)) ? fs.readFileSync(path.join(dir, s.snapshot), "utf8") : null;
  return [
    `### 手 #${s.step}（${(s as any).tc}・${s.actor}）`,
    `操作: ${JSON.stringify(s.action)}`,
    `結果: ${s.result}`,
    `考え（主観）: ${s.thought}`,
    snap ? `この手の後の画面（アクセシビリティのスナップショット）:\n${clip(snap, 7000)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** 世界の初期状態の説明（spec を書く人に渡す。シナリオの事前設定だけ。摩擦の答えは含まない）。 */
function worldStateText(scenario: Scenario | null): string {
  const cfg = (scenario?.events ?? []).filter((e) => e.action.kind === "pleiad_config");
  if (!cfg.length) return "Pleiad は導入したばかりの状態（ログインも作業フォルダーの設定もしていない）。";
  return cfg
    .map((e) => {
      const a = e.action as PleiadConfigAction;
      return [
        "管理者が前もって次を済ませた状態:",
        a.login ? "- AI のアカウントにログイン済み" : "",
        a.work_folder ? `- 作業フォルダー ${a.work_folder} を作り、それを使う会話を 1 つ作った` : "",
        a.first_message ? `- その会話で「${a.first_message}」と送り、AI の返事が届いている` : "",
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n");
}

function specPrompt(c: Cluster, f: Finding, dir: string, scenario: Scenario | null): string {
  const steps = readJsonl<ActorStepRecord>(path.join(dir, "actors.jsonl"));
  const facts = readJsonl<FactBase>(path.join(dir, "facts.jsonl"));
  const first = Math.min(...(f.steps.length ? f.steps : [Infinity]));
  const mine = steps.filter((s) => s.actor === f.actor || !f.actor);
  // 摩擦の手と、その直前の 3 手（どの画面から始まったか）
  const before = mine.filter((s) => s.step < first).slice(-3);
  const hit = mine.filter((s) => f.steps.includes(s.step)).slice(0, 8);
  const ev = facts.filter((x) => f.evidence.facts.includes(x.id!)).map((x) => maskSecrets(JSON.stringify(x)));
  return maskSecrets(`## 摩擦（${c.id}、${c.k}/${c.n} 回で起きた）
題: ${c.title}
分類: ${c.cause} / ${c.severity}
起きたこと（事実から）: ${f.observed}
本人の受け取り方（主観）: ${f.actor_view}
失ったもの: ${f.impact}

## 根拠の事実
${ev.join("\n")}

## 世界の初期状態
${worldStateText(scenario)}

## 摩擦の直前の手
${before.map((s) => stepBlock(dir, s)).join("\n\n") || "（なし）"}

## 摩擦の手
${hit.map((s) => stepBlock(dir, s)).join("\n\n")}

この摩擦を再現するテストを書いてください。`);
}

function extractCode(text: string): string | null {
  const m = /```(?:ts|typescript)?\s*\n([\s\S]*?)```/.exec(text);
  const code = (m ? m[1] : text).trim();
  if (!/\btest\(/.test(code) || !/process\.env\.PLEIAD_URL/.test(code) || /token=/.test(code)) return null;
  return code + "\n";
}

export async function specRunnerImage(log: (m: string) => void = () => {}): Promise<string> {
  const dir = path.join(findRoot(), "docker");
  const h = createHash("sha256");
  for (const f of ["specrunner.Dockerfile", "specrunner.config.mjs"]) h.update(fs.readFileSync(path.join(dir, f)));
  const image = `worldsim/specrunner:${h.digest("hex").slice(0, 12)}`;
  if ((await docker(["image", "inspect", image])).code !== 0) {
    log(`spec 実行のイメージをビルド: ${image}`);
    await dockerOk(["build", "-f", path.join(dir, "specrunner.Dockerfile"), "-t", image, dir], { timeoutMs: 900_000 });
  }
  return image;
}

interface PwResult {
  status: string;
  duration_ms: number;
  error?: string;
}

/** まっさらな世界を立て、シナリオの事前設定を置いてから、spec を 1 本走らせる。 */
export async function runSpecInFreshWorld(opts: { rw: ResolvedWorld; scenario: Scenario | null; specFile: string; runId: string; workDir: string; image: string; log?: (m: string) => void }): Promise<PwResult> {
  const say = opts.log ?? (() => {});
  fs.mkdirSync(opts.workDir, { recursive: true });
  const infra = new Infra(opts.rw, opts.runId, opts.workDir);
  let relay: AiRelay | null = null;
  try {
    try {
      await infra.useImages();
    } catch {
      await infra.prepareImages(say);
    }
    infra.writeCompose();
    await infra.up();
    await infra.setup(say);
    const si = infra.standIn;
    // spec の実行では AI の代役は決まった返事（canned）。LLM は呼ばない
    if (si) {
      relay = new AiRelay(infra.container(infra.pleiadId), async (req) => cannedReply(si, req.text));
      await relay.start();
    }
    for (const e of opts.scenario?.events ?? []) {
      if (e.action.kind !== "pleiad_config") continue;
      const a = e.action as PleiadConfigAction;
      await infra.pleiadConfig({ login: a.login, work_folder: a.work_folder, first_message: a.first_message });
      await relay?.settle();
    }
    const outDir = path.join(opts.workDir, "out");
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    const base = path.basename(opts.specFile);
    const r = await docker(
      [
        "run", "--rm",
        "--name", `${infra.project}-specrunner`,
        "--network", `${infra.project}_world`,
        "-e", `PLEIAD_URL=${infra.appUrl(infra.pleiadId ?? Object.keys(infra.apps)[0])}`,
        "-e", "PLAYWRIGHT_JSON_OUTPUT_NAME=/out/results.json",
        "-v", `${toSlash(path.resolve(opts.specFile))}:/opt/specs/tests/${base}:ro`,
        "-v", `${toSlash(path.resolve(outDir))}:/out`,
        opts.image,
        "npx", "playwright", "test",
      ],
      { timeoutMs: 300_000 },
    );
    fs.writeFileSync(path.join(outDir, "stdout.txt"), maskSecrets(r.stdout + "\n" + r.stderr));
    return parsePwJson(path.join(outDir, "results.json"), r.stdout + r.stderr);
  } finally {
    relay?.stop();
    await infra.down(true).catch(() => {});
  }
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

/** 摩擦のまとまりから spec を作って走らせ、<run>/specs/results.json に書く。 */
export async function generateAndRunSpecs(
  runDir: string,
  j: RunJudgement,
  opts: { llm?: LlmProvider; model?: string; minK?: number; max?: number; repair?: number; run?: boolean; budget?: CostBudget; log?: (m: string) => void } = {},
): Promise<SpecsReport> {
  const say = opts.log ?? ((m: string) => console.error(m));
  const model = opts.model ?? process.env.WORLDSIM_SPEC_MODEL ?? "sonnet";
  const llm = withBudget(opts.llm ?? createProvider({ model, profile: "isolated", timeoutMs: 600_000 }), opts.budget, { throws: true });
  const usage = { calls: 0, cost_usd: 0, input_tokens: 0, output_tokens: 0, wall_ms: 0 };
  const add = (r: LlmResult) => {
    usage.calls++;
    usage.cost_usd += r.costUsd;
    usage.input_tokens += r.usage.inputTokens + r.usage.cacheCreationTokens + r.usage.cacheReadTokens;
    usage.output_tokens += r.usage.outputTokens;
    usage.wall_ms += r.wallMs;
  };
  const specsDir = path.join(runDir, "specs");
  fs.mkdirSync(specsDir, { recursive: true });
  const { picked, skipped, minK } = pickClusters(j, opts.minK, opts.max ?? 3);
  const image = opts.run === false || !picked.length ? "" : await specRunnerImage(say);
  const runId = path.basename(path.resolve(runDir));
  const out: SpecResult[] = [];
  for (const c of picked) {
    const m = confirmedAppUxMembers(j, c)[0] ?? c.members[0];
    const tj: TrialJudgement | undefined = j.trials.find((t) => t.trial === m.trial);
    const f = tj?.findings[m.index];
    const res: SpecResult = { cluster: c.id, title: c.title, rate: c.rate, k: c.k, n: c.n, file: `specs/${c.id}.spec.ts`, attempts: [], status: "not_run", reproduced: false, duration_ms: 0 };
    out.push(res);
    if (!tj || !f) {
      res.status = "error";
      res.error = "代表の摩擦が見つからない";
      continue;
    }
    const dir = tj.dir;
    const rw = JSON.parse(fs.readFileSync(path.join(dir, "resolved_world.json"), "utf8")) as ResolvedWorld;
    const scenario = fs.existsSync(path.join(dir, "scenario.json")) ? (JSON.parse(fs.readFileSync(path.join(dir, "scenario.json"), "utf8")) as Scenario) : null;
    const prompt = specPrompt(c, f, dir, scenario);
    let messages = prompt;
    const file = path.join(specsDir, `${c.id}.spec.ts`);
    for (let attempt = 0; attempt <= (opts.repair ?? 1); attempt++) {
      say(`[spec] ${c.id} を書いている（${attempt + 1} 回目）`);
      const r = await llm.complete({ actorId: "spec", system: SPEC_SYSTEM, prompt: messages });
      add(r);
      const code = extractCode(r.text);
      if (!code) {
        res.attempts.push({ status: "error", duration_ms: 0, error: "コードの形が違う（test( / PLEIAD_URL が無い、か URL を書き込んだ）" });
        messages = `${prompt}\n\n（前の答えはきまりに合いませんでした。\`\`\`ts のコード 1 つだけで、process.env.PLEIAD_URL を開いてください）`;
        continue;
      }
      fs.writeFileSync(file, code);
      if (opts.run === false) {
        res.status = "not_run";
        break;
      }
      say(`[spec] ${c.id} を走らせる（まっさらな世界）`);
      const pw = await runSpecInFreshWorld({ rw, scenario, specFile: file, runId: `${runId}-spec-${c.id}`, workDir: path.join(specsDir, `world-${c.id}`), image, log: say });
      res.attempts.push(pw);
      res.status = pw.status as SpecResult["status"];
      res.duration_ms = pw.duration_ms;
      res.error = pw.error;
      say(`[spec] ${c.id}: ${pw.status}`);
      if (pw.status === "passed") break;
      // 書き方の誤り（要素が見つからない等）なら、エラーを見せて 1 回だけ直させる
      messages = `${prompt}\n\n## 前に書いたテスト\n\`\`\`ts\n${code}\`\`\`\n\n## それを走らせた結果（${pw.status}）\n${clip(pw.error ?? "", 2500)}\n\n画面の名前の取り違え・待ち方の誤りなど、テストの書き方の誤りなら直してください。摩擦が本当に起きなかったと読めるなら、確かめる内容は変えずにそのまま返してください。`;
    }
    res.reproduced = res.status === "passed";
  }
  llm.dispose?.();
  usage.cost_usd = Math.round(usage.cost_usd * 1e5) / 1e5;
  const report: SpecsReport = {
    run_dir: path.resolve(runDir),
    image,
    model,
    provider: llm.name,
    min_k: minK,
    convention: "摩擦の再現テスト。passed = 摩擦がまっさらな世界でも再現した / failed = 再現しなかった（か spec の誤り）。",
    specs: out,
    skipped_clusters: skipped,
    llm: usage,
  };
  fs.writeFileSync(path.join(specsDir, "results.json"), JSON.stringify(report, null, 2));
  // 世界のフォルダー（compose.yaml・seed）は残さない。走らせた出力（out/）だけ残す
  for (const c of picked) {
    for (const sub of ["seed", "compose.yaml"]) fs.rmSync(path.join(specsDir, `world-${c.id}`, sub), { recursive: true, force: true });
  }
  return report;
}
