import { zeroUsage, type LlmProvider, type LlmRequest, type LlmResult } from "./types.ts";

/** 台本どおりに返す LLM（テスト・配線確認用）。actorId ごとに順に 1 つずつ返し、尽きたら最後の手を繰り返す。 */
export class ScriptedProvider implements LlmProvider {
  readonly name = "scripted";
  private cursor = new Map<string, number>();
  calls: LlmRequest[] = [];

  constructor(
    private scripts: Record<string, (string | object | ((req: LlmRequest) => string | object))[]>,
    actors: Record<string, { steps: number }> = {},
  ) {
    for (const [id, actor] of Object.entries(actors)) this.cursor.set(id, actor.steps);
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    this.calls.push(req);
    const list = this.scripts[req.actorId] ?? [];
    const i = this.cursor.get(req.actorId) ?? 0;
    this.cursor.set(req.actorId, i + 1);
    const step = list.length ? list[Math.min(i, list.length - 1)] : { thought: "（台本なし）", action: { type: "finish" } };
    const v = typeof step === "function" ? step(req) : step;
    const text = typeof v === "string" ? v : JSON.stringify(v);
    return { text, usage: zeroUsage(), costUsd: 0, wallMs: 0 };
  }
}
