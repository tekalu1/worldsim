// 組み込みの口に渡す AI。用意した 2 つ（Claude API・台本）のほかは、Model の形を呼ぶ側が作る。
// 鍵は渡されたものだけを使う（環境変数は読まない）。
import { AnthropicProvider, DEFAULT_BASE_URL, type Effort } from "../llm/anthropic.ts";

export interface ModelRequest {
  /** 試行ごとに違う文字列（台本の進み具合などを、試行ごとに分けるため）。 */
  run: string;
  /** 1 から。評価役の呼び出しは 0。 */
  trial: number;
  /** 人物の id。評価役の呼び出しは judge で始まる。 */
  actor: string;
  system: string;
  prompt: string;
  signal?: AbortSignal;
}

export interface ModelReply {
  text: string;
  /** 費用の上限（limits.maxCostUsd）は、この値を足して数える。 */
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  error?: string;
}

export interface Model {
  /** 記録に残す呼び名。鍵などを入れない。 */
  name: string;
  complete(request: ModelRequest): Promise<ModelReply>;
}

export interface ClaudeApiOptions {
  apiKey: string;
  /** haiku / sonnet / opus か、モデルの ID（既定 haiku）。 */
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  effort?: Effort;
  thinking?: "off";
}

/** Claude API を直接呼ぶ口。 */
export function claudeApi(o: ClaudeApiOptions): Model {
  if (!o.apiKey) throw new Error("claudeApi: apiKey が空");
  const provider = new AnthropicProvider({
    apiKey: o.apiKey,
    model: o.model ?? "haiku",
    baseUrl: o.baseUrl ?? DEFAULT_BASE_URL,
    timeoutMs: o.timeoutMs ?? 120_000,
    maxTokens: 16_000,
    maxRetries: 4,
    effort: o.effort,
    thinking: o.thinking,
  });
  return {
    name: provider.name,
    async complete(req) {
      const r = await provider.complete({ actorId: req.actor, system: req.system, prompt: req.prompt });
      return {
        text: r.text,
        costUsd: r.costUsd,
        inputTokens: r.usage.inputTokens + r.usage.cacheCreationTokens + r.usage.cacheReadTokens,
        outputTokens: r.usage.outputTokens,
        error: r.error,
      };
    },
  };
}

/** 台本の 1 手。返事の文字列、{thought, action} のオブジェクト、または依頼を見て決める関数。 */
export type ScriptStep = string | object | ((request: ModelRequest) => string | object);

/**
 * AI を呼ばない台本。人物の id ごとに手を順に返し、台本が尽きたら最後の手を繰り返す。台本の無い人物は finish。
 * 手が関数なら、依頼（それまでの出来事が prompt に入っている）を見て決められる。
 */
export function scripted(scripts: Record<string, ScriptStep[]>): Model {
  const cursor = new Map<string, number>();
  return {
    name: "scripted",
    async complete(req) {
      const list = scripts[req.actor] ?? [];
      const key = `${req.run}/${req.actor}`;
      const i = cursor.get(key) ?? 0;
      cursor.set(key, i + 1);
      // 評価役の後の段（まとめなど）は、台本が無ければ読めない返事にして、決まった規則のほうに任せる
      const step = list[Math.min(i, list.length - 1)] ?? (req.actor.startsWith("judge-") ? "-" : { thought: "", action: { type: "finish" } });
      const out = typeof step === "function" ? step(req) : step;
      return { text: typeof out === "string" ? out : JSON.stringify(out), costUsd: 0 };
    },
  };
}
