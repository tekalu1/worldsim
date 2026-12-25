// まとまりの費用の上限: 1 回の実行（runs/<id> の試行の合計＋評価役）で使った額を数え、超えたら次の呼び出しをしない。
// 試行ごとの上限（scenario の limits.max_cost_usd）はそのまま別に効く。数えるだけで、置き場も AI の提供元も知らない。
// 同時に走っている呼び出しは止められないので、超える額はその本数ぶんまで。
import { zeroUsage, type LlmProvider } from "./llm.ts";

export class CostBudget {
  readonly limitUsd: number;
  spentUsd: number;

  constructor(limitUsd: number, spentUsd = 0) {
    if (!Number.isFinite(limitUsd) || limitUsd < 0) throw new Error(`費用の上限は 0 以上の数: ${limitUsd}`);
    this.limitUsd = limitUsd;
    this.spentUsd = spentUsd;
  }

  get exceeded(): boolean {
    return this.spentUsd >= this.limitUsd;
  }

  get message(): string {
    return `まとまりの費用の上限 $${this.limitUsd} に達した（使った額 $${this.spentUsd.toFixed(4)}）`;
  }
}

/**
 * provider の呼び出しを budget に数える。budget が無ければそのまま返す。
 * 上限に達した後は呼ばない。throws なら投げる（評価役: 欠けた結果をファイルに残さない）、でなければ error を返す（試行: 次の区切りで止まる）。
 */
export function withBudget(provider: LlmProvider, budget: CostBudget | undefined, { throws = false } = {}): LlmProvider {
  if (!budget) return provider;
  return {
    name: provider.name,
    dispose: () => provider.dispose?.(),
    async complete(req) {
      if (budget.exceeded) {
        if (throws) throw new Error(budget.message);
        return { text: "", usage: zeroUsage(), costUsd: 0, wallMs: 0, error: budget.message };
      }
      const r = await provider.complete(req);
      budget.spentUsd += r.costUsd;
      return r;
    },
  };
}
