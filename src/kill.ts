// 起こした処理を、その処理がさらに起こしたものごと終わらせる。
import { spawn, spawnSync, type ChildProcess } from "node:child_process";

/** 親をたどって、pid の下の処理を集める（Windows 以外）。 */
function descendants(pid: number): number[] {
  const rows = (spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).stdout ?? "").trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number));
  const under = (p: number): number[] => rows.filter(([, parent]) => parent === p).flatMap(([child]) => [child, ...under(child)]);
  return under(pid);
}

export function killTree(p: ChildProcess): void {
  if (!p.pid || p.exitCode !== null || p.signalCode !== null) return;
  if (process.platform === "win32") {
    // Windows の kill は 1 つしか終わらせない（docker compose・docker build は、下で動く別の処理が続きをやる）
    spawn("taskkill", ["/PID", String(p.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => p.kill());
    return;
  }
  for (const pid of descendants(p.pid)) {
    try {
      process.kill(pid);
    } catch {
      /* もう終わっている */
    }
  }
  p.kill();
}
