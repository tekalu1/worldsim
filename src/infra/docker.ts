import { spawn } from "node:child_process";

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

/** シェルを通さずにコマンドを走らせる（Windows でも引数が壊れない）。 */
export function exec(cmd: string, args: string[], opts: { cwd?: string; timeoutMs?: number; input?: string; env?: NodeJS.ProcessEnv } = {}): Promise<ExecResult> {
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
      resolve(r);
    };
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          p.kill();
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

export async function docker(args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Promise<ExecResult> {
  return exec("docker", args, opts);
}

export async function dockerOk(args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Promise<ExecResult> {
  const r = await docker(args, opts);
  if (r.code !== 0) throw new Error(`docker ${args.slice(0, 3).join(" ")} が失敗 (code=${r.code}): ${(r.stderr || r.stdout).slice(-800)}`);
  return r;
}
