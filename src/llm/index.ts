// AI の提供元を選ぶ所。CLI・実行環境・評価役・比較は、提供元の実装を直に作らず、ここを通す。
// api = Claude API を直接 / cli = Claude Code CLI / scripted = 台本（AI を呼ばない）。
// 名前を指定しない（または claude）ときは、WORLDSIM_LLM、それも無ければ鍵があれば api・無ければ cli。
import type { LlmProvider } from "../core/llm.ts";
import { AnthropicProvider, apiKeyFromEnv, DEFAULT_BASE_URL, EFFORTS, type Effort } from "./anthropic.ts";
import { ClaudeCliProvider, defaultClaudeOptions, type ClaudeOptions } from "./claude.ts";
import { demoScripts } from "./demo.ts";
import { ScriptedProvider } from "./scripted.ts";

export type LlmKind = "api" | "cli" | "scripted";

export interface ProviderOptions {
  /** claude は指定しないのと同じ。 */
  kind?: LlmKind | "claude";
  model?: string;
  profile?: ClaudeOptions["profile"];
  timeoutMs?: number;
  /** 見本の台本を選び、分岐では人物ごとに済んだ手の次から始める。 */
  demo?: { scenario: string; actors?: Record<string, { steps: number }> };
  /** 以下は api だけに効く。 */
  effort?: Effort;
  thinking?: "off";
}

export function resolveLlmKind(requested: string | undefined, profile: ClaudeOptions["profile"], env: NodeJS.ProcessEnv = process.env): LlmKind {
  const asked = requested && requested !== "claude" ? requested : env.WORLDSIM_LLM;
  if (!asked || asked === "claude") return apiKeyFromEnv(env) && profile === "isolated" ? "api" : "cli";
  if (asked !== "api" && asked !== "cli" && asked !== "scripted") throw new Error(`LLM は api / cli / scripted: ${asked}`);
  // inherit はユーザーの CLAUDE.md や設定を読ませる CLI だけのもの
  if (asked === "api" && profile === "inherit") throw new Error("profile inherit は cli だけで使える");
  return asked;
}

/** 人物の呼び出しの速さの調整（api だけ）。評価役には効かせない。 */
export function actorTuning(env: NodeJS.ProcessEnv = process.env): Pick<ProviderOptions, "effort" | "thinking"> {
  const effort = env.WORLDSIM_LLM_EFFORT || undefined;
  if (effort !== undefined && !EFFORTS.includes(effort as Effort)) throw new Error(`WORLDSIM_LLM_EFFORT は ${EFFORTS.join(" / ")}: ${effort}`);
  const thinking = env.WORLDSIM_LLM_THINKING || undefined;
  if (thinking !== undefined && thinking !== "off") throw new Error(`WORLDSIM_LLM_THINKING は off だけ: ${thinking}`);
  return { effort: effort as Effort | undefined, thinking };
}

export function createProvider(o: ProviderOptions = {}): LlmProvider {
  const base = defaultClaudeOptions();
  const profile = o.profile ?? base.profile;
  const kind = resolveLlmKind(o.kind, profile);
  if (kind === "scripted") return new ScriptedProvider(demoScripts(o.demo?.scenario), o.demo?.actors);
  const model = o.model ?? base.model;
  const timeoutMs = o.timeoutMs ?? base.timeoutMs;
  if (kind === "cli") return new ClaudeCliProvider({ ...base, model, profile, timeoutMs });
  return new AnthropicProvider({
    apiKey: apiKeyFromEnv() ?? "",
    model,
    baseUrl: process.env.WORLDSIM_ANTHROPIC_BASE_URL || DEFAULT_BASE_URL,
    timeoutMs,
    maxTokens: 16_000,
    maxRetries: 4,
    effort: o.effort,
    thinking: o.thinking,
  });
}
