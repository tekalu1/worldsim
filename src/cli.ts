#!/usr/bin/env node
import { unsupportedEvents } from "./core/run.ts";
import { DOCKER_EVENT_KINDS } from "./infra/docker-env.ts";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadScenario, loadWorld, needsContainers, resolveWorld, ValidationError, type ResolvedWorld } from "./load.ts";
import { gitResolveRef, Infra } from "./infra/infra.ts";
import { loadCheckpoint, parseCheckpointSpecs, type CheckpointSpec } from "./checkpoint.ts";
import type { RunOptions } from "./run.ts";
import type { Scenario } from "./core/schema.ts";
import { CostBudget } from "./core/budget.ts";
import { startupError } from "./preflight.ts";

const USAGE = `worldsim — World に Actor を置いて、シナリオどおりに業務をさせ、対象アプリの摩擦を観測する

使い方:
  worldsim run --world <world.yaml> --scenario <scenario.yaml> --out <runs/run_id> [--runs N] [--concurrency K]
               [--llm api|cli|scripted] [--model haiku] [--profile isolated|inherit] [--max-llm-calls n] [--max-wall-minutes m] [--max-cost-usd x]
               [--max-run-cost-usd x] [--keep] [--append] [--analyze]
      対象のアプリの無い World（メールと共有フォルダーだけ）は、Docker なしで動く
      --llm      api = Claude API を直接（鍵は WORLDSIM_ANTHROPIC_API_KEY か ANTHROPIC_API_KEY）/ cli = claude コマンド / scripted = 台本（AI なし）。
                 省くと、鍵があれば api・無ければ cli（WORLDSIM_LLM でも指定できる。analyze・compare も同じ）
      --max-cost-usd は 1 試行の上限。--max-run-cost-usd は試行の合計と、後の analyze の評価役を合わせた上限
      --runs N   N 試行を別々の Compose の世界で並列に走らせる（runs/<id>/trial-01..・summary.json）。省くと 1 試行（--out に直接）
      --scenario は、--runs と一緒なら繰り返し指定でき、同じ World の違う 1 日を 1 つの Run に並べる（N は 1 日ごとの回数）
      --append   --out の Run の後ろに試行を足す / --analyze  続けて analyze（--specs none）まで行う。どちらも --runs と一緒に使う
      --checkpoint-at 09:30[,10:00]      その仮想時刻に世界を固めて Checkpoint を取る（<out>/checkpoints/<id>/）。繰り返し指定できる
      --checkpoint-on <event-id>[:before|:after]   そのイベントの直前・直後（既定 after）に取る
      --checkpoint-stop                  指定の Checkpoint を全部取ったら Run を止める（stop_reason = checkpoint_done）
  worldsim run --from <run>/<trial>/checkpoints/<id> [--scenario <scenario.yaml>] --out <runs/run_id> [...]
      Checkpoint の世界を初期状態にして、その時刻から Scenario の残りのイベントで続ける（分岐）。--world は要らない（Checkpoint の World）。
      --scenario を省くと分岐元と同じ Scenario。別の Scenario なら、その時刻以降のイベントが流れる
  worldsim intake <資料のフォルダー> [--out <runs/run_id>] [--name <名前>] [--runs N] [--days N] [--add j7,j12] [--no-run] [--model sonnet] [--llm api|cli] [--concurrency 3] [--max-run-cost-usd x]
      職場の資料（Markdown・テキスト・CSV・PDF・Word・Excel・メール・画像・文字起こし）から World・Scenario を作り、Docker なしで動かして、つまずきの一覧まで出す
      → .worldsim/intake/<名前>/（world.yaml・scenario.yaml・言えることと根拠・送った記録）と runs/intake-<名前>/。--no-run は職場を作るだけ
      仕事の種類が多い資料は、いくつかの「1 日」に分けて動かす（--days で 1 日の数の上限。短い資料は 1、長い資料は 3）。残りは「まだ動かしていない仕事」として並べる
      --add      まだ動かしていない仕事を選んで 1 日分を足し、その 1 日だけを動かして、前の Run のつまずきの一覧に合わせる
  worldsim analyze <runs/run_id> [--specs run|write|none] [--rejudge] [--min-k k] [--rules <決まりの文書>]… [--max-run-cost-usd x]
      Judge → 摩擦のまとまりと再現率 k/N → 再現した摩擦の自動テストを作り、直す前の版で失敗することを確かめる → analysis.json・digest.md
      1 試行のフォルダーを渡すと、規則の集計（metrics.json・digest.md）だけ作り直す
  worldsim handoff <runs/run_id>
      つまずきごとに、開発する AI・人に渡す包み（<run>/handoff/<つまずき>/handoff.md・handoff.json・画面の写真・自動テスト）を作る
  worldsim verify <runs/run_id>/handoff/<つまずき> [--app <id>=<直したソースのフォルダー|git の版|版の名前>] [--env <id>:K=V] [--test-only]
               [--world <world.yaml>] [--scenario <scenario.yaml>] [--runs N] [--max-cost-usd x] [--max-run-cost-usd x]
      「このつまずきが直ったか」を確かめる（自動テスト → 同じシナリオの流し直し → 直す前との比較）。直っていれば終了コード 0
  worldsim compare <runs/A> <runs/B> [--out <dir>] [--target <つまずき>] [--match cause|llm|title] [--max-run-cost-usd x]
      2 つの Run を比べる（完了時間の中央値・HTTP/JS エラー率・逸脱率・やり直し、目標達成率、つまずきを見直した判定と回数）
  worldsim doubts <決まりの文書…> [--out <dir>] [--top 10] [--llm api|cli] [--concurrency 3] [--max-run-cost-usd x]
      決まりの文書（Markdown・テキスト）から、人が判断に迷いそうな文を上から並べ、上位に理由・割れる場面・聞く相手と聞くことを付ける
      → doubts.json・doubts.md（--out を省くと runs/doubts-<文書の名前>/）
  worldsim list                                       runs/ の下の Run・比較の一覧
  worldsim mcp                                        stdio の MCP サーバー（道具: run / analyze / handoff / verify / compare / list）
  worldsim studio [--port p] [--runs-dir <dir>]       Run Artifact を読んで描く Web UI（127.0.0.1 だけ。URL のトークンは起動ごとに変わる）
  worldsim validate --world <world.yaml> [--scenario <scenario.yaml>] [--out <dir>]
  worldsim infra --world <world.yaml> --out <dir>     起動・初期化の時間を測る（Actor は走らせない）
`;

function runIdFrom(out: string): string {
  return path.basename(path.resolve(out));
}

async function main(): Promise<number> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(USAGE);
    return cmd ? 0 : 1;
  }
  if (cmd === "mcp") {
    const { serveStdio } = await import("./mcp.ts");
    await serveStdio();
    return new Promise<number>(() => {}); // stdin が閉じるまで動き続ける
  }
  if (cmd === "studio") {
    const { values: sv } = parseArgs({ args: rest, options: { port: { type: "string" }, "runs-dir": { type: "string" } } });
    const { serveStudio } = await import("./studio.ts");
    const port = sv.port === undefined ? 0 : Number(sv.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) return (console.error("--port は 0〜65535"), 2);
    const s = await serveStudio({ port, runsDir: sv["runs-dir"] ? path.resolve(sv["runs-dir"]) : undefined });
    console.log(`WorldSim Studio: ${s.url}\n（127.0.0.1 だけで待っている。この URL のトークンは起動のたびに変わる。止めるときは Ctrl+C）`);
    return new Promise<number>(() => {}); // Ctrl+C まで動き続ける
  }
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      specs: { type: "string" },
      rejudge: { type: "boolean", default: false },
      "min-k": { type: "string" },
      target: { type: "string" },
      top: { type: "string" },
      match: { type: "string" },
      world: { type: "string" },
      scenario: { type: "string", multiple: true },
      append: { type: "boolean", default: false },
      analyze: { type: "boolean", default: false },
      out: { type: "string" },
      llm: { type: "string", default: "claude" },
      model: { type: "string" },
      profile: { type: "string" },
      keep: { type: "boolean", default: false },
      "max-llm-calls": { type: "string" },
      "max-wall-minutes": { type: "string" },
      "max-cost-usd": { type: "string" },
      "max-run-cost-usd": { type: "string" },
      runs: { type: "string" },
      rules: { type: "string", multiple: true },
      concurrency: { type: "string" },
      "checkpoint-at": { type: "string", multiple: true },
      "checkpoint-on": { type: "string", multiple: true },
      "checkpoint-stop": { type: "boolean", default: false },
      from: { type: "string" },
      name: { type: "string" },
      "no-run": { type: "boolean", default: false },
      days: { type: "string" },
      add: { type: "string" },
      app: { type: "string", multiple: true },
      env: { type: "string", multiple: true },
      "test-only": { type: "boolean", default: false },
    },
  });
  // Ctrl+C を受けて自分で終わる段と、起こした側（Studio）からの "stop"。Windows では signal が子に届かないので、IPC で話す
  const stop = new AbortController(), halt = () => stop.abort();
  process.on("message", (m) => m === "stop" && halt());
  if (cmd === "analyze") {
    const dir = positionals[0] ?? values.out;
    if (!dir) return (console.error("Run のフォルダーが要る\n" + USAGE), 2);
    if (fs.existsSync(path.join(dir, "facts.jsonl"))) {
      // 1 試行のフォルダー: 規則の集計だけ作り直す
      const { analyzeDir } = await import("./analyze.ts");
      const m = analyzeDir(dir);
      console.log(`OK: ${dir}/metrics.json, digest.md を作り直した（手数 ${m.steps.total}）。Judge と k/N は Run のフォルダー（trial-01.. の親）で`);
      return 0;
    }
    const specs = (values.specs ?? "run") as "run" | "write" | "none";
    if (!["run", "write", "none"].includes(specs)) return (console.error("--specs は run / write / none"), 2);
    const { analyzeAgain } = await import("./run-days.ts");
    const maxRunCostUsd = values["max-run-cost-usd"] ? Number(values["max-run-cost-usd"]) : undefined;
    const { DoubtsInputError } = await import("./doubts.ts");
    let a;
    try {
      a = await analyzeAgain(dir, { signal: stop.signal, specs, rejudge: values.rejudge, minK: values["min-k"] ? Number(values["min-k"]) : undefined, rules: values.rules, maxRunCostUsd });
    } catch (e) {
      if (e instanceof DoubtsInputError) return (console.error(e.message), 2);
      if (stop.signal.aborted) return (console.error("止めた。もう一度始められる"), 1);
      throw e;
    }
    console.log(
      JSON.stringify(
        {
          aggregate: a.aggregate,
          clusters: a.clusters.map((c) => ({ id: c.id, title: c.title, k: c.k, n: c.n, cause: c.cause, severity: c.severity })),
          specs: a.specs?.specs.map((s) => ({ cluster: s.cluster, file: s.file, status: s.status })),
        },
        null,
        2,
      ),
    );
    console.log(`OK: ${dir}/analysis.json, digest.md, judge.json${a.specs ? ", specs/" : ""}`);
    return 0;
  }
  if (cmd === "handoff") {
    const dir = positionals[0];
    if (!dir) return (console.error("Run のフォルダーが要る\n" + USAGE), 2);
    const { writeHandoffs } = await import("./handoff.ts");
    const r = writeHandoffs(dir, { log: (m) => console.error(m) });
    console.log(r.index);
    console.log(`OK: ${r.out_dir}/index.md`);
    return 0;
  }
  if (cmd === "verify") {
    const dir = positionals[0];
    if (!dir) return (console.error("包みのフォルダー <run>/handoff/<つまずき> が要る\n" + USAGE), 2);
    const apps: Record<string, string> = {};
    const env: Record<string, Record<string, string>> = {};
    for (const a of values.app ?? []) {
      const m = /^([^=]+)=(.+)$/.exec(a);
      if (!m) return (console.error(`--app は <id>=<フォルダーか ref>: ${a}`), 2);
      apps[m[1]] = m[2];
    }
    for (const e of values.env ?? []) {
      const m = /^([^:]+):([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(e);
      if (!m) return (console.error(`--env は <id>:名前=値: ${e}`), 2);
      env[m[1]] = { ...env[m[1]], [m[2]]: m[3] };
    }
    const { verify, renderVerify } = await import("./verify.ts");
    const r = await verify({
      packageDir: dir,
      apps,
      env,
      world: values.world,
      scenario: values.scenario?.[0],
      testOnly: values["test-only"],
      runs: values.runs ? Number(values.runs) : undefined,
      concurrency: values.concurrency ? Number(values.concurrency) : undefined,
      llm: values.llm as RunOptions["llm"],
      maxCostUsd: values["max-cost-usd"] ? Number(values["max-cost-usd"]) : undefined,
      maxRunCostUsd: values["max-run-cost-usd"] ? Number(values["max-run-cost-usd"]) : undefined,
    });
    console.log(renderVerify(r, path.resolve(dir)));
    return r.verdict === "直った" || (values["test-only"] && r.verdict === "テストは通った") ? 0 : 1;
  }
  if (cmd === "compare") {
    const [a, b] = positionals;
    if (!a || !b) return (console.error("比べる 2 つの Run が要る\n" + USAGE), 2);
    const { compareRuns, CompareError } = await import("./compare.ts");
    try {
      const match = values.match === "title" || values.match === "cause" || values.match === "llm" ? values.match : undefined;
      if (values.match && !match) return (console.error("--match は cause / llm / title"), 2);
      // LLM は compareRuns が match（既定 llm）を見て作る。ここで null を渡すと、既定のときに LLM が呼ばれない
      const r = await compareRuns(a, b, { match, target: values.target, outDir: values.out, maxCostUsd: values["max-run-cost-usd"] ? Number(values["max-run-cost-usd"]) : undefined });
      console.log(JSON.stringify({ target: r.target, decision: r.decision, goals: r.goals, metrics: r.metrics, frictions: r.frictions, match: r.match, recheck: r.recheck }, null, 2));
      console.log(`OK: ${r.out_dir}/compare.json, compare.md`);
      return 0;
    } catch (e) {
      if (e instanceof CompareError) return (console.error(e.message), 2);
      throw e;
    }
  }
  if (cmd === "doubts") {
    if (!positionals.length) return (console.error("決まりの文書が要る\n" + USAGE), 2);
    const top = values.top === undefined ? undefined : Number(values.top);
    const concurrency = values.concurrency === undefined ? undefined : Number(values.concurrency);
    if (top !== undefined && (!Number.isInteger(top) || top < 0)) return (console.error("--top は 0 以上の整数"), 2);
    if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1)) return (console.error("--concurrency は 1 以上の整数"), 2);
    const { doubtsInFiles, DoubtsInputError } = await import("./doubts.ts");
    try {
      const r = await doubtsInFiles(positionals, {
        llm: values.llm as RunOptions["llm"],
        outDir: values.out,
        top,
        concurrency,
        maxCostUsd: values["max-run-cost-usd"] ? Number(values["max-run-cost-usd"]) : undefined,
        log: (m) => console.error(m),
      });
      for (const d of r.rules.filter((d) => d.doubt !== undefined)) console.log(`${d.rank}. ${d.path}:${d.line} ${d.heading}${d.doubt ? `「${d.doubt.quote.replace(/\s+/g, " ")}」` : ""}`);
      console.log(`OK: ${r.out_dir}/doubts.json, doubts.md（AI ${r.llm.calls} 回、$${r.llm.cost_usd.toFixed(2)}）`);
      return 0;
    } catch (e) {
      if (e instanceof DoubtsInputError) return (console.error(e.message), 2);
      throw e;
    }
  }
  if (cmd === "intake") {
    const folder = positionals[0];
    if (!folder) return (console.error("資料のフォルダーが要る\n" + USAGE), 2);
    const [runs, concurrency, days] = [values.runs, values.concurrency, values.days].map((v) => (v === undefined ? undefined : Number(v)));
    if ([runs, concurrency, days].some((n) => n !== undefined && (!Number.isInteger(n) || n < 1))) return (console.error("--runs・--concurrency・--days は 1 以上の整数"), 2);
    const { addDay, intake } = await import("./intake.ts");
    const { intakeDir } = await import("./intake-store.ts");
    const { IntakeError } = await import("./core/intake.ts");
    const llm = values.llm as RunOptions["llm"];
    if (llm) process.env.WORLDSIM_LLM = llm; // 評価役も、選んだ送り先だけを使う
    const budget = values["max-run-cost-usd"] ? new CostBudget(Number(values["max-run-cost-usd"])) : undefined;
    process.once("SIGINT", halt);
    let made;
    try {
      const o = { name: values.name, llm, model: values.model, concurrency, days, budget, signal: stop.signal };
      made = values.add === undefined ? await intake(folder, o) : await addDay(intakeDir(folder, o), values.add.split(",").map((s) => s.trim()).filter(Boolean), o);
    } catch (e) {
      if (e instanceof IntakeError) return (console.error(e.message), 2);
      throw e;
    }
    const { dayFile } = await import("./intake-store.ts");
    const list = () => {
      const left = made.jobs.filter((j) => j.day === null);
      if (left.length) console.log(`まだ動かしていない仕事 ${left.length} 件（資料にある ${made.jobs.length} 種類のうち。--add で選んで足す）:`);
      for (const j of left) console.log(`  ${j.id}. ${j.name}${j.cannot ? `（動かせなかった: ${j.cannot}）` : j.later ? `（ほかの日にする: ${j.later}）` : ""}`);
    };
    console.error(`読み取り ${Math.round(made.llm.wall_ms / 1000)} 秒・AI ${made.llm.calls} 回・送った量 ${made.llm.sent_chars.toLocaleString("en")} 字`);
    if (values["no-run"]) return (list(), console.log(`OK: ${["world.yaml", ...made.days.map((_, i) => dayFile(i))].map((f) => path.join(made.dir, f)).join(", ")}`), 0);
    const { runDays, sameWorkplace } = await import("./run-days.ts");
    const { SEEN_TEXT, sizeText } = await import("./core/issues.ts");
    const { cutText } = await import("./core/analyze.ts");
    // 作り直した職場の記録を、前の職場の記録と混ぜない
    const base = path.join("runs", `intake-${path.basename(made.dir)}`);
    let out = values.out ?? base;
    for (let n = 2; !values.out && fs.existsSync(out); n++) out = `${base}-${n}`;
    // 足した 1 日は、同じ職場の一番新しい Run に足して、課題の一覧を 1 つにする。直した後の職場の記録は混ぜない
    let run = made.days, append = false;
    if (values.add !== undefined) {
      run = made.days.slice(-1);
      const last = values.out ?? [base, ...Array.from({ length: 99 }, (_, i) => `${base}-${i + 2}`)].filter((d) => fs.existsSync(d)).pop();
      append = Boolean(last && sameWorkplace(last, made.world, made.days));
      if (append) out = last!;
      else if (last) console.error(`${last} は、いまの職場を最後まで流したものではないので、足した 1 日だけを新しい Run にする`);
    }
    const [scenario, ...more] = run;
    let ran;
    try {
      ran = await runDays({ world: made.world, baseDir: made.dir, scenario, more, days: run.map((d) => made.days.indexOf(d) + 1), append, outDir: out, runs: runs ?? 1, concurrency, llm, budget, paper: made.paper, analyze: true, signal: stop.signal });
    } catch (e) {
      if (stop.signal.aborted) return (console.error(`止めた。つまずきは worldsim analyze ${out} --specs none で探せる`), 1);
      throw e;
    }
    const a = ran.analysis;
    if (!a) return (console.error(ran.summary.stopped ? "止めた" : `動かせなかった: ${ran.summary.trials.flatMap((t) => t.error ?? []).join(" / ")}`), 1);
    const nameOf = (id: string) => made.world.actors.find((p) => p.id === id || made.world.infrastructure.workstations[p.workstation].mail === id)?.name ?? id;
    for (const c of a.aggregate.cuts ?? []) console.log(`最後まで動いていない 1 日（trial ${c.trial}）: ${cutText(c, nameOf)}`);
    for (const i of (a.issues?.issues ?? []).filter((x) => !x.folded)) console.log(`${i.id}. [${SEEN_TEXT[i.seen ?? "run"]}] ${i.title}${i.trials.length && sizeText(i.size, i.n) ? `（${sizeText(i.size, i.n)}）` : ""}${i.guess ? " ※推測の上" : ""}`);
    const folded = (a.issues?.issues ?? []).filter((x) => x.folded).length;
    if (folded) console.log(`資料にあったほかの困りごと ${folded} 件は digest.md に`);
    for (const x of made.paper.cannot) console.log(`動かせない範囲: ${x.what}（${x.why}）`);
    list();
    console.log(`OK: ${out}/digest.md`);
    return 0;
  }
  if (cmd === "list") {
    const { listRuns } = await import("./mcp.ts");
    for (const r of listRuns(path.resolve("runs"))) console.log(`${r.kind.padEnd(7)} ${r.id}${r.trials ? `  試行 ${r.trials}` : ""}${r.scenario ? `  ${r.scenario}` : ""}${r.completed ? `  完了 ${r.completed}` : ""}${r.cost_usd !== undefined ? `  $${r.cost_usd}` : ""}${r.analyzed ? "  分析済み" : ""}`);
    return 0;
  }
  // 分岐（--from）は Checkpoint の中の World の解決結果を使うので、--world は要らない
  const fromCp = cmd === "run" && values.from ? loadCheckpoint(values.from) : null;
  if (!values.world && !fromCp) {
    console.error("--world が要る\n" + USAGE);
    return 2;
  }
  const { world, baseDir } = fromCp ? { world: (JSON.parse(fromCp.resolvedWorldJson) as ResolvedWorld).world, baseDir: process.cwd() } : loadWorld(values.world!);

  if (cmd === "validate") {
    const rw = resolveWorld(world, baseDir, gitResolveRef);
    for (const file of values.scenario ?? []) {
      const bad = unsupportedEvents(loadScenario(file, world), { eventKinds: needsContainers(world) ? DOCKER_EVENT_KINDS : new Set() });
      if (bad.length) {
        console.error(`この世界の実行環境はまだ起こせない出来事があります: ${bad.map((u) => `${u.id}（${u.kind}）`).join(", ")}`);
        return 1;
      }
    }
    if (values.out) {
      fs.mkdirSync(values.out, { recursive: true });
      fs.writeFileSync(path.join(values.out, "resolved_world.json"), JSON.stringify(rw, null, 2));
    }
    const pleiad = rw.resolved.pleiad.repo ? ` pleiad=${rw.resolved.pleiad.commit?.slice(0, 12) ?? "(解決できない)"}` : "";
    console.log(`OK: world=${world.name}${values.scenario ? " scenario OK" : ""} apps=${Object.keys(rw.resolved.apps).join(",")}${pleiad}`);
    return 0;
  }

  if (cmd === "infra") {
    if (!values.out) return (console.error("--out が要る"), 2);
    const error = await startupError();
    if (error) return (console.error(error), 2);
    fs.mkdirSync(values.out, { recursive: true });
    const rw = resolveWorld(world, baseDir, gitResolveRef);
    const infra = new Infra(rw, runIdFrom(values.out), values.out);
    try {
      await infra.prepareImages((m) => console.log(m));
      infra.writeCompose();
      await infra.up();
      await infra.setup((m) => console.log(m));
      const firstUp = { ...infra.timings };
      console.log("isolation:", JSON.stringify(await infra.verifyIsolation()));
      for (const id of Object.keys(infra.apps)) console.log(`${id} url:`, infra.appUrl(id).replace(/token=.*/, "token=***"));
      await infra.reset();
      console.log("isolation(after reset):", JSON.stringify(await infra.verifyIsolation()));
      const out = { first_up: firstUp, after_reset: infra.timings };
      console.log(JSON.stringify(out, null, 2));
      fs.writeFileSync(path.join(values.out, "infra_timings.json"), JSON.stringify(out, null, 2));
    } finally {
      await infra.down(true);
    }
    return 0;
  }

  if (cmd === "run") {
    if ((!values.scenario && !fromCp) || !values.out) return (console.error("--scenario と --out が要る（--from のときは --scenario を省くと分岐元の Scenario）\n" + USAGE), 2);
    // --from で --scenario を省くと、分岐元の Run と同じ Scenario（保存済みの検証済みの定義）で続ける
    const [scenario, ...more] = values.scenario ? values.scenario.map((f) => loadScenario(f, world)) : [JSON.parse(fromCp!.scenarioJson) as Scenario];
    if (!values.runs && (more.length || values.append || values.analyze)) return (console.error("いくつかの --scenario・--append・--analyze は、--runs と一緒に使う"), 2);
    let checkpoints: CheckpointSpec[] | undefined;
    try {
      checkpoints = values["checkpoint-at"]?.length || values["checkpoint-on"]?.length ? parseCheckpointSpecs(values["checkpoint-at"], values["checkpoint-on"]) : undefined;
    } catch (e) {
      return (console.error((e as Error).message), 2);
    }
    const { checkIntakeWorld } = await import("./intake.ts");
    const place = values.world ? checkIntakeWorld(values.world, world, scenario, ...more) : null;
    const error = await startupError({ ...values, containers: needsContainers(world) });
    if (error) return (console.error(error), 2);
    const common = {
      signal: stop.signal,
      world,
      baseDir,
      scenario,
      checkpoints,
      checkpointStop: values["checkpoint-stop"],
      from: values.from,
      llm: values.llm as RunOptions["llm"],
      model: values.model,
      profile: values.profile as "inherit" | "isolated" | undefined,
      maxLlmCalls: values["max-llm-calls"] ? Number(values["max-llm-calls"]) : undefined,
      maxWallMinutes: values["max-wall-minutes"] ? Number(values["max-wall-minutes"]) : undefined,
      maxCostUsd: values["max-cost-usd"] ? Number(values["max-cost-usd"]) : undefined,
      budget: values["max-run-cost-usd"] ? new CostBudget(Number(values["max-run-cost-usd"])) : undefined,
    };
    if (values.runs) {
      const { runDays } = await import("./run-days.ts");
      let ran;
      try {
        ran = await runDays({ ...common, more, days: place?.nos, paper: place?.paper, append: values.append, analyze: values.analyze, outDir: values.out, runs: Number(values.runs), concurrency: values.concurrency ? Number(values.concurrency) : undefined });
      } catch (e) {
        if (values.analyze && stop.signal.aborted) return (console.error("止めた。もう一度始められる"), 1);
        throw e;
      }
      const s = ran.summary;
      console.log(JSON.stringify({ run_id: s.run_id, runs: s.runs, concurrency: s.concurrency, wall_ms: s.wall_ms, trials: s.trials.map((t) => ({ trial: t.trial, stop_reason: t.stop_reason, steps: t.steps, llm_error_steps: t.llm_error_steps, cost_usd: t.cost_usd })), totals: s.totals }, null, 2));
      return ran.analysis || s.trials.every((t) => t.status === "ok") ? 0 : 1;
    }
    if (place) {
      fs.mkdirSync(values.out, { recursive: true });
      fs.writeFileSync(path.join(values.out, "intake.json"), JSON.stringify(place.paper, null, 2));
    }
    const { runSimulation } = await import("./run.ts");
    const summary = await runSimulation({ ...common, outDir: values.out, keep: values.keep });
    console.log(JSON.stringify(summary, null, 2));
    if (summary.llm_error_steps) console.error(`⚠ AI の失敗で決められなかった手 ${summary.llm_error_steps}`);
    if (summary.script_failures) {
      console.error(`台本の手が失敗したので、実走は失敗です: ${summary.script_failures.join(" / ")}`);
      return 1;
    }
    return 0;
  }

  console.error(`不明なコマンド: ${cmd}\n` + USAGE);
  return 2;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    if (e.code === "EADDRINUSE") console.error(`ポート ${e.port} は使用中です。npm run studio で --port を省くと空きポートを選びます。`);
    else console.error(e instanceof ValidationError ? e.message : e);
    process.exit(1);
  },
);
