// 進みの控えを書いている処理が、まだ動いているか。番号（pid）は使い回されるので、控えのファイルを触り続けていることも見る。
import fs from "node:fs";

const EVERY_MS = 2000, SILENT_MS = 60_000;

/** 動いている間、控えのファイルの時刻を進め続ける。返り値を呼ぶとやめる。 */
export function beat(file: string): () => void {
  const timer = setInterval(() => {
    const now = new Date();
    fs.utimes(file, now, now, () => {}); // 置き換えている途中なら、次で触る
  }, EVERY_MS).unref();
  return () => clearInterval(timer);
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function beating(file: string, pid: number | null | undefined): boolean {
  return Boolean(pid) && pidAlive(pid!) && Date.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) < SILENT_MS;
}
