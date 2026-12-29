// 部品で解く読み方を、別のスレッドで動かす。時間とメモリの上限を超えたら、スレッドごと止める。
import { Worker } from "node:worker_threads";
import { broken, tooBig, UnreadError, type Part, type Picture } from "./part.ts";
import type { UnreadCode } from "../core/intake.ts";

export interface Limits { ms: number; mb: number }
export const LIMITS: Limits = { ms: 120_000, mb: 1500 };

let idle: Worker | undefined, turn: Promise<unknown> = Promise.resolve();

function start(limits: Limits): Worker {
  const worker = new Worker(new URL("./worker.js", import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: limits.mb }, stdout: true, stderr: true });
  worker.on("error", () => {}); // 仕事の無い間・止める途中の失敗は、知らせる相手が無い
  worker.on("exit", () => {
    if (idle === worker) idle = undefined;
  });
  return worker;
}

type Answer = { value?: Part[] | Picture; unread?: { code: UnreadCode; message: string } };

function once(job: { ext: string; bytes: Buffer; ref?: string }, limits: Limits): Promise<Part[] | Picture> {
  const worker = idle ?? start(limits), before = process.memoryUsage.rss();
  idle = undefined;
  worker.ref();
  return new Promise((ok, no) => {
    const end = (keep: boolean) => {
      clearTimeout(timer);
      clearInterval(watch);
      worker.off("message", answer).off("error", failed).off("exit", gone);
      if (keep) {
        worker.unref(); // 次に読む物のために残す。残っていても、本体は終われる
        idle = worker;
      } else void worker.terminate();
    };
    const stop = (e: UnreadError) => {
      end(false);
      no(e);
    };
    const heavy = () => tooBig(`読むのに ${limits.mb} MB を超えるメモリが要る`);
    const answer = (m: Answer) => {
      end(true);
      if (m.value) ok(m.value);
      else no(m.unread ? new UnreadError(m.unread.code, m.unread.message) : broken());
    };
    const failed = (e: NodeJS.ErrnoException) => stop(e.code === "ERR_WORKER_OUT_OF_MEMORY" ? heavy() : broken());
    const gone = () => stop(broken());
    const timer = setTimeout(() => stop(tooBig(`読むのに ${limits.ms / 1000} 秒を超える`)), limits.ms);
    // 広げた中身は、スレッドの上限（resourceLimits）に入らない所に置かれるので、増えた分も見る
    const watch = setInterval(() => {
      if (process.memoryUsage.rss() - before > limits.mb * 1024 * 1024) stop(heavy());
    }, 50);
    worker.on("message", answer).on("error", failed).on("exit", gone).postMessage(job);
  });
}

/** 1 件ずつ読む。並べると、メモリの上限が 1 件の物でなくなる。 */
function queued<T>(job: Parameters<typeof once>[0], limits: Limits): Promise<T> {
  const mine = turn.then(() => once(job, limits));
  turn = mine.catch(() => {});
  return mine as Promise<T>;
}
export const readApart = (ext: string, bytes: Buffer, limits = LIMITS) => queued<Part[]>({ ext, bytes }, limits);
export const pictureApart = (ext: string, bytes: Buffer, ref: string, limits = LIMITS) => queued<Picture>({ ext, bytes, ref }, limits);
