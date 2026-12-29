// Claude Code CLI（ヘッドレス）を LLM の口にする。純粋なテキスト入出力。
// 注意: Windows では shell:true で起こさない（引数が壊れる）。argv の配列で渡し、プロンプトは標準入力で渡す。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { zeroUsage, type LlmProvider, type LlmRequest, type LlmResult } from "./types.ts";

export interface ClaudeOptions {
  model: string;
  /**
   * isolated = --safe-mode ＋ --system-prompt で Actor の system だけにする（既定。Phase 1 から）
   * inherit  = claude の既定のまま（ユーザーの CLAUDE.md・skills・設定が読まれる。Actor の system はプロンプトの頭に入れる）。
   *            明示したときだけ使う（--profile inherit か WORLDSIM_LLM_PROFILE=inherit）
   */
  profile: "inherit" | "isolated";
  bin: string;
  timeoutMs: number;
}

export function resolveProfile(v: string | undefined): ClaudeOptions["profile"] {
  if (v === undefined || v === "") return "isolated";
  if (v === "inherit" || v === "isolated") return v;
  throw new Error(`LLM の profile は inherit か isolated: ${v}`);
}

export const defaultClaudeOptions = (): ClaudeOptions => ({
  model: process.env.WORLDSIM_LLM_MODEL ?? "haiku",
  profile: resolveProfile(process.env.WORLDSIM_LLM_PROFILE),
  bin: process.env.WORLDSIM_CLAUDE_BIN ?? "claude",
  timeoutMs: 120_000,
});

/** 親（Pleiad や Claude Code）の環境変数が子に漏れて、子が親のセッションとして振る舞わないように落とす。WorldSim 用の API の鍵も渡さない。 */
export const SCRUB_ENV = /^(CLAUDECODE|CLAUDE_AGENT_SDK|CLAUDE_CODE_|AGENT_HOST_|PLEIAD_|AGENT_BROWSER_|WORLDSIM_ANTHROPIC_)/;

export function scrubbedEnv(src: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(src)) if (!SCRUB_ENV.test(k)) env[k] = v;
  // 起動のときの更新確認・遥測などの通信を止める（1 回あたりの CLI の待ちが約 1.2 秒 → 約 0.5 秒。Phase 1 の実測）
  if (src.WORLDSIM_CLAUDE_NONESSENTIAL !== "on") env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  return env;
}

export function buildArgs(opts: ClaudeOptions, system: string, streamJson = false, schema?: LlmRequest["responseSchema"]): string[] {
  const args = ["-p", "--output-format", streamJson ? "stream-json" : "json", "--model", opts.model, "--tools", "", "--strict-mcp-config", "--no-session-persistence"];
  if (schema) args.push("--json-schema", JSON.stringify(schema));
  if (streamJson) args.push("--verbose", "--input-format", "stream-json");
  if (opts.profile === "isolated") args.push("--safe-mode", "--system-prompt", system);
  return args;
}

export function buildStdin(opts: ClaudeOptions, req: Pick<LlmRequest, "system" | "prompt">): string {
  return opts.profile === "isolated" ? req.prompt : `${req.system}\n\n---\n\n${req.prompt}`;
}

export function buildStreamJsonStdin(opts: ClaudeOptions, req: Pick<LlmRequest, "system" | "prompt" | "images">): string {
  const text = buildStdin(opts, req);
  const content: unknown[] = [{ type: "text", text }];
  for (const image of req.images ?? []) content.push({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } });
  return JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
}

export function parseClaudeJson(out: string, wallMs: number): LlmResult {
  let j: any;
  try {
    j = JSON.parse(out);
  } catch {
    return { text: "", usage: zeroUsage(), costUsd: 0, wallMs, error: `claude の出力が JSON ではない: ${out.slice(0, 200)}` };
  }
  const u = j.usage ?? {};
  return {
    text: j.structured_output != null ? JSON.stringify(j.structured_output) : typeof j.result === "string" ? j.result : "",
    usage: {
      inputTokens: u.input_tokens ?? 0,
      outputTokens: u.output_tokens ?? 0,
      cacheCreationTokens: u.cache_creation_input_tokens ?? 0,
      cacheReadTokens: u.cache_read_input_tokens ?? 0,
    },
    costUsd: j.total_cost_usd ?? 0,
    wallMs,
    apiMs: j.duration_api_ms,
    error: j.is_error ? `claude がエラーを返した: ${String(j.result).slice(0, 200)}` : undefined,
  };
}

export function parseClaudeStreamJson(out: string, wallMs: number): LlmResult {
  let result: any = null;
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line);
      if (j.type === "result") result = j;
    } catch {
    }
  }
  if (!result) return { text: "", usage: zeroUsage(), costUsd: 0, wallMs, error: `claude の stream-json に result が無い: ${out.slice(0, 200)}` };
  return parseClaudeJson(JSON.stringify(result), wallMs);
}

export class ClaudeCliProvider implements LlmProvider {
  readonly name: string;
  private cwd: string;

  constructor(private opts: ClaudeOptions = defaultClaudeOptions()) {
    this.name = `claude-cli:${opts.model}:${opts.profile}`;
    // 捨て cwd（リポジトリの CLAUDE.md や設定を拾わせない）
    this.cwd = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-llm-"));
  }

  dispose(): void {
    // Windows では、止めた直後の claude が少しの間フォルダーを放さない（rmSync の maxRetries は、このときやり直さない）
    for (let left = 20; ; left--) {
      try {
        return fs.rmSync(this.cwd, { recursive: true, force: true });
      } catch (e) {
        if (!left) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      }
    }
  }

  complete(req: LlmRequest): Promise<LlmResult> {
    const t0 = Date.now();
    const streamJson = (req.images?.length ?? 0) > 0;
    return new Promise((resolve) => {
      const p = spawn(this.opts.bin, buildArgs(this.opts, req.system, streamJson, req.responseSchema), { cwd: this.cwd, env: scrubbedEnv(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      let out = "";
      let err = "";
      let done = false;
      const finish = (r: LlmResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", stop);
        resolve(r);
      };
      const stop = () => p.kill();
      if (req.signal?.aborted) stop();
      else req.signal?.addEventListener("abort", stop, { once: true });
      const timer = setTimeout(() => {
        p.kill();
        finish({ text: "", usage: zeroUsage(), costUsd: 0, wallMs: Date.now() - t0, error: `claude が ${this.opts.timeoutMs}ms で終わらない` });
      }, this.opts.timeoutMs);
      p.stdout.setEncoding("utf8").on("data", (d) => (out += d));
      p.stderr.setEncoding("utf8").on("data", (d) => (err += d));
      p.on("error", (e) => finish({ text: "", usage: zeroUsage(), costUsd: 0, wallMs: Date.now() - t0, error: `claude を起動できない: ${e.message}` }));
      p.on("close", (code) => {
        const wall = Date.now() - t0;
        if (!out.trim()) return finish({ text: "", usage: zeroUsage(), costUsd: 0, wallMs: wall, error: `claude が空の出力で終了(code=${code}): ${err.slice(0, 200)}` });
        finish(streamJson ? parseClaudeStreamJson(out, wall) : parseClaudeJson(out, wall));
      });
      p.stdin.on("error", () => {});
      p.stdin.end(streamJson ? buildStreamJsonStdin(this.opts, req) : buildStdin(this.opts, req));
    });
  }
}
