// LLM の口（差し替え可能）。純粋なテキスト入出力だけ。ツールも MCP も渡さない。
export interface LlmImage {
  data: string;
  mediaType: "image/jpeg" | "image/png" | "image/webp" | "image/gif";
}

export interface LlmRequest {
  /** 呼んでいる Actor（scripted が台本を引くのに使う）。 */
  actorId: string;
  system: string;
  prompt: string;
  images?: LlmImage[];
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

export interface LlmResult {
  text: string;
  usage: LlmUsage;
  costUsd: number;
  /** 呼び出しの実時間（ミリ秒）。 */
  wallMs: number;
  /** API 側の処理時間（分かれば）。 */
  apiMs?: number;
  error?: string;
}

export interface LlmProvider {
  readonly name: string;
  complete(req: LlmRequest): Promise<LlmResult>;
}

export const zeroUsage = (): LlmUsage => ({ inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 });
