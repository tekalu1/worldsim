import { spawn } from "node:child_process";
import { killTree } from "../kill.ts";

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  input?: string;
  env?: NodeJS.ProcessEnv;
  /** 中止の合図。走っていれば、その下の処理ごと終わらせる。 */
  signal?: AbortSignal;
}

/** シェルを通さずにコマンドを走らせる（Windows でも引数が壊れない）。 */
export function exec(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (r: ExecResult) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", stop);
      resolve(r);
    };
    const stop = () => killTree(p);
    if (opts.signal?.aborted) stop();
    else opts.signal?.addEventListener("abort", stop, { once: true });
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          killTree(p);
          finish({ code: null, stdout, stderr: stderr + `\n(timeout ${opts.timeoutMs}ms)`, ms: Date.now() - t0 });
        }, opts.timeoutMs)
      : null;
    p.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    p.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    p.on("error", (e) => finish({ code: null, stdout, stderr: stderr + String(e.message), ms: Date.now() - t0 }));
    p.on("close", (code) => finish({ code, stdout, stderr, ms: Date.now() - t0 }));
    p.stdin.on("error", () => {});
    p.stdin.end(opts.input ?? "");
  });
}

export async function docker(args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  return exec("docker", args, opts);
}

export async function dockerOk(args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  const r = await docker(args, opts);
  if (r.code !== 0) throw new Error(`docker ${args.slice(0, 3).join(" ")} が失敗 (code=${r.code}): ${(r.stderr || r.stdout).slice(-800)}`);
  return r;
}

/** compose の project に残っているコンテナ・ネットワーク・ボリュームを消す。 */
export async function removeProject(project: string): Promise<void> {
  const label = ["--filter", `label=com.docker.compose.project=${project}`];
  // 止める直前に頼んだものが、少し遅れてできることがある。無くなったのを見てから終わる
  for (let i = 0; i < 5; i++) {
    let left = 0;
    for (const [list, remove] of [
      [["ps", "-aq"], ["rm", "-f", "-v"]],
      [["network", "ls", "-q"], ["network", "rm"]],
      [["volume", "ls", "-q"], ["volume", "rm"]],
    ]) {
      const ids = (await docker([...list, ...label], { timeoutMs: 60_000 })).stdout.split(/\s+/).filter(Boolean);
      if (ids.length) await docker([...remove, ...ids], { timeoutMs: 120_000 });
      left += ids.length;
    }
    if (!left) return;
  }
}
