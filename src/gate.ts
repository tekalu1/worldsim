// AI の呼び出しの前に置く門。同時の本数を絞り、止める合図で全部の呼び出しを終わらせる。
import type { LlmProvider } from "./core/llm.ts";

export interface GateOptions {
  /** 同時に流す本数。省くと絞らない。 */
  size?: number;
  signal?: AbortSignal;
  /** 止めたときに投げる誤り。 */
  stopped?: () => Error;
}

/** 中止されたら、走っている呼び出しが止まるのを少しだけ待って、投げる。 */
export function gate(llm: LlmProvider, { size = Infinity, signal, stopped = () => new Error("止めた") }: GateOptions): LlmProvider {
  let free = size;
  const waiting: (() => void)[] = [];
  const aborted = new Promise<void>((r) => signal?.addEventListener("abort", () => r(), { once: true }));
  return {
    name: llm.name,
    dispose: () => llm.dispose?.(),
    async complete(req) {
      if (free > 0) free--;
      else await new Promise<void>((r) => waiting.push(r));
      try {
        if (signal?.aborted) throw stopped();
        const call = llm.complete({ ...req, signal });
        await Promise.race([call, aborted]);
        if (!signal?.aborted) return await call;
        await Promise.race([call.catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
        throw stopped();
      } finally {
        const next = waiting.shift();
        if (next) next();
        else free++;
      }
    },
  };
}
