import assert from "node:assert/strict";
import { test } from "node:test";
import { createHeap, Engine, type EngineActor, type TurnResult } from "../src/core/engine.ts";

test("ヒープは小さい順に取り出す", () => {
  const h = createHeap<number>((a, b) => a < b);
  for (const n of [5, 3, 9, 1, 7, 3, 0]) h.push(n);
  const out: number[] = [];
  while (h.size) out.push(h.pop() as number);
  assert.deepEqual(out, [0, 1, 3, 3, 5, 7, 9]);
  assert.equal(h.pop(), undefined);
});

const actor = (id: string, log: string[], turns: ((now: number) => TurnResult)[]): EngineActor => {
  let i = 0;
  return {
    id,
    async takeTurn(now) {
      log.push(`${id}@${now}`);
      const t = turns[Math.min(i++, turns.length - 1)];
      return t(now);
    },
  };
};

test("仮想時計は次に動く Actor へ飛び、同時刻ではイベントが先に起きる", async () => {
  const log: string[] = [];
  const e = new Engine(0, 1000);
  e.addActor(actor("a", log, [() => ({ durationMs: 100 }), () => ({ durationMs: 400 }), () => ({ durationMs: 10_000 })]));
  e.addActor(actor("b", log, [() => ({ durationMs: 250 }), () => ({ durationMs: 10_000 })]));
  e.addEvent({ id: "ev", at: 100, fire: async (now) => void log.push(`ev@${now}`) });
  const r = await e.run();
  assert.deepEqual(log, ["a@0", "b@0", "ev@100", "a@100", "b@250", "a@500"]);
  assert.equal(r.reason, "stop_time");
  assert.equal(r.now, 1000);
});

test("idle の Actor は wake されるまで動かない / 手の途中（busy）の Actor は邪魔されない", async () => {
  const log: string[] = [];
  const e = new Engine(0, 10_000);
  const a = actor("a", log, [() => ({ durationMs: 0, idle: true }), () => ({ durationMs: 0, idle: true })]);
  e.addActor(a);
  e.addEvent({
    id: "wake",
    at: 3000,
    fire: async () => {
      e.wake("a");
      e.wake("a"); // 2 回呼んでも 1 回しか動かない（予約は新しい版だけが有効）
    },
  });
  const r = await e.run();
  assert.deepEqual(log, ["a@0", "a@3000"]);
  assert.equal(r.reason, "quiescent");
});

test("待ち（interruptible）は wake で早く目覚め、そうでない手は wake されても予定どおり", async () => {
  const log: string[] = [];
  const e = new Engine(0, 100_000);
  e.addActor(actor("waiter", log, [() => ({ durationMs: 60_000, interruptible: true }), () => ({ durationMs: 0, idle: true })]));
  e.addActor(actor("worker", log, [() => ({ durationMs: 50_000 }), () => ({ durationMs: 0, idle: true })]));
  e.addEvent({
    id: "ping",
    at: 1000,
    fire: async () => {
      e.wake("waiter");
      e.wake("worker");
    },
  });
  await e.run();
  assert.deepEqual(log.filter((l) => l.startsWith("waiter")), ["waiter@0", "waiter@1000"]);
  assert.deepEqual(log.filter((l) => l.startsWith("worker")), ["worker@0", "worker@50000"]);
});

test("一緒の仕事は、手の途中の人がその手を終えてから始まる。手の結果は仕事の前に出る", async () => {
  const log: string[] = [];
  const e: Engine = new Engine(0, 100_000, { afterTurn: async (now, id) => void (id === "a" && now === 1000 && e.reserveWork(["a", "b"], 5000)) });
  e.addActor(actor("a", log, [() => ({ durationMs: 1000, acting: true }), () => ({ durationMs: 0 }), () => ({ durationMs: 0, idle: true })]));
  e.addActor(actor("b", log, [() => ({ durationMs: 3000, acting: true }), () => ({ durationMs: 0 }), () => ({ durationMs: 0, idle: true })]));
  await e.run();
  assert.deepEqual(log, ["a@0", "b@0", "a@1000", "b@3000", "a@8000", "b@8000"]);
});

test("afterTurn の停止・条件イベントの発火、shouldStop の上限", async () => {
  const log: string[] = [];
  const e1 = new Engine(0, 100_000, {
    afterTurn: async (now) => (now >= 200 ? { stop: "stop_condition" } : undefined),
  });
  e1.addActor(actor("a", log, [() => ({ durationMs: 100 })]));
  const r1 = await e1.run();
  assert.equal(r1.reason, "stop_condition");
  assert.equal(r1.now, 200);

  const fired: number[] = [];
  let n = 0;
  const e2 = new Engine(0, 100_000, {
    afterTurn: async () => (n++ === 0 ? { fire: [{ id: "cond", at: 0, fire: async (now: number) => void fired.push(now) }] } : undefined),
    shouldStop: () => (fired.length && n > 3 ? "limit:llm_calls" : null),
  });
  e2.addActor(actor("a", [], [() => ({ durationMs: 10 })]));
  const r2 = await e2.run();
  assert.deepEqual(fired, [0]);
  assert.equal(r2.reason, "limit:llm_calls");
});
