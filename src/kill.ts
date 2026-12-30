// 起こした処理を、その処理がさらに起こしたものごと終わらせる。
import { spawn, spawnSync, type ChildProcess } from "node:child_process";

/** 親をたどって、pid の下の処理を集める（Windows 以外）。 */
function descendants(pid: number): number[] {
  const rows = (spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).stdout ?? "").trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number));
  const under = (p: number): number[] => rows.filter(([, parent]) => parent === p).flatMap(([child]) => [child, ...under(child)]);
  return under(pid);
}

/** 自分で起こしていない処理は、番号で指す。 */
export function killTree(p: ChildProcess | number): void {
  const pid = typeof p === "number" ? p : p.pid;
  if (!pid || (typeof p !== "number" && (p.exitCode !== null || p.signalCode !== null))) return;
  const kill = (id: number) => {
    try {
      process.kill(id);
    } catch {
      /* もう終わっている */
    }
  };
  if (process.platform === "win32") {
    // Windows の kill は 1 つしか終わらせない（docker compose・docker build は、下で動く別の処理が続きをやる）
    spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => kill(pid));
    return;
  }
  for (const id of [...descendants(pid), pid]) kill(id);
}
