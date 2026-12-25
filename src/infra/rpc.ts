// Workstation コンテナの中の agent.mjs と、docker exec -i の標準入出力（JSON Lines）で話す。ポートは開けない。
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";

export interface RpcEvent {
  ts: string;
  type: string;
  [k: string]: unknown;
}

export interface RpcResponse<T = any> {
  ok: boolean;
  result?: T;
  error?: { code: string; message: string; detail?: string };
  events: RpcEvent[];
  /** コンテナ内での処理時間。 */
  ms: number;
  /** ホストから見た往復時間。 */
  rtt: number;
}

export interface RpcClient {
  call<T = any>(op: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<RpcResponse<T>>;
  close(): Promise<void>;
}

export function connectWorkstation(container: string): RpcClient {
  const p: ChildProcessWithoutNullStreams = spawn("docker", ["exec", "-i", container, "node", "/opt/ws/agent.mjs"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let seq = 0;
  let closed = false;
  const pending = new Map<number, { resolve: (r: RpcResponse) => void; t0: number; timer: NodeJS.Timeout }>();
  let stderr = "";
  p.stderr.setEncoding("utf8").on("data", (d) => (stderr = (stderr + d).slice(-2000)));
  const rl = readline.createInterface({ input: p.stdout });
  rl.on("line", (line) => {
    let r: any;
    try {
      r = JSON.parse(line);
    } catch {
      return;
    }
    const w = pending.get(r.id);
    if (!w) return;
    pending.delete(r.id);
    clearTimeout(w.timer);
    w.resolve({ ok: r.ok, result: r.result, error: r.error, events: r.events ?? [], ms: r.ms ?? 0, rtt: Date.now() - w.t0 });
  });
  const failAll = (msg: string) => {
    closed = true;
    for (const [id, w] of pending) {
      clearTimeout(w.timer);
      w.resolve({ ok: false, error: { code: "RPC_CLOSED", message: msg }, events: [], ms: 0, rtt: Date.now() - w.t0 });
      pending.delete(id);
    }
  };
  p.on("close", (code) => failAll(`workstation の接続が閉じた (code=${code}) ${stderr.slice(-300)}`));
  p.on("error", (e) => failAll(`docker exec を起動できない: ${e.message}`));
  p.stdin.on("error", () => {});

  return {
    call(op, args = {}, timeoutMs = 60_000) {
      return new Promise((resolve) => {
        const t0 = Date.now();
        if (closed) return resolve({ ok: false, error: { code: "RPC_CLOSED", message: "workstation の接続が閉じている" }, events: [], ms: 0, rtt: 0 });
        const id = ++seq;
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve({ ok: false, error: { code: "RPC_TIMEOUT", message: `${op} が ${timeoutMs}ms で返らない` }, events: [], ms: 0, rtt: Date.now() - t0 });
        }, timeoutMs);
        pending.set(id, { resolve, t0, timer });
        p.stdin.write(JSON.stringify({ id, op, args }) + "\n");
      });
    },
    async close() {
      if (closed) return;
      p.stdin.end();
      await new Promise<void>((r) => {
        const t = setTimeout(() => {
          p.kill();
          r();
        }, 5000);
        p.on("close", () => {
          clearTimeout(t);
          r();
        });
      });
    },
  };
}
