// Run の進みの控え（runs/<id>/progress.json）。動かす処理が書き、Studio が読む。Studio を開き直しても、進みと終わり方が分かる。
import fs from "node:fs";
import path from "node:path";
import { beat, beating } from "./alive.ts";
import { put } from "./intake-store.ts";

/** 始めた試行。時刻はミリ秒。 */
export interface TrialMark { trial: number; day?: number; started: number; ended?: number; error?: string }
export interface RunProgress {
  stage: "run" | "analyze";
  status: "running" | "ok" | "error" | "stopped";
  pid: number;
  /** 今の段を始めた時刻。 */
  started: number;
  /** Studio が起こした処理。 */
  studio?: true;
  /** 資料から作った職場なら、その取り込みの名前。 */
  intake?: string;
  /** Run の後に、続けて課題を探す。 */
  analyze?: boolean;
  /** この処理が動かす 1 日の番号と、1 日ごとの回数。 */
  days?: number[];
  n?: number;
  /** 前からある試行の数。0 でなければ、後ろに足している。 */
  before?: number;
  concurrency?: number;
  trials?: TrialMark[];
  /** 分析の、済んだ数と全部の数。 */
  steps?: { done: number; total: number };
}

export const progressFile = (runDir: string) => path.join(runDir, "progress.json");

/** 控えを読む。書き終えずに消えた処理は、止まったことにする。 */
export function readRunProgress(runDir: string): RunProgress | null {
  const file = progressFile(runDir);
  let p: RunProgress;
  try {
    p = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  return p.status === "running" && !beating(file, p.pid) ? { ...p, status: "stopped" } : p;
}

export function track(runDir: string, first: Omit<RunProgress, "status" | "pid" | "started">) {
  fs.mkdirSync(runDir, { recursive: true });
  const file = progressFile(runDir);
  const state: RunProgress = { ...first, status: "running", pid: process.pid, started: Date.now(), ...(process.channel ? { studio: true as const } : {}) };
  const step = (v: Partial<RunProgress>) => {
    Object.assign(state, v);
    put(file, JSON.stringify(state, null, 2));
  };
  step({});
  const quiet = beat(file);
  return {
    state, step,
    end(status: Exclude<RunProgress["status"], "running">) {
      quiet();
      step({ status });
    },
  };
}

/** keep に無い試行のフォルダーを消す。後から足した分を途中で止めたとき、Run を足す前に戻す。 */
export async function dropTrials(runDir: string, keep: (trial: number) => boolean): Promise<void> {
  // rmSync は、Windows の Node 23.5 では、日本語を含むパスで処理ごと落ちる
  for (const d of fs.readdirSync(runDir)) {
    const n = /^trial-(\d+)$/.exec(d)?.[1];
    if (n && !keep(Number(n))) await fs.promises.rm(path.join(runDir, d), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}
