// AI の提供元を選ぶ所。CLI・実行環境・評価役・比較は、提供元の実装を直に作らず、ここを通す。
import type { LlmProvider } from "../core/llm.ts";
import { ClaudeCliProvider, defaultClaudeOptions } from "./claude.ts";
import { demoScripts } from "./demo.ts";
import { ScriptedProvider } from "./scripted.ts";

export interface ProviderOptions {
  /** 省くと claude。scripted は台本（AI を呼ばない）。 */
  kind?: "claude" | "scripted";
  model?: string;
  profile?: "inherit" | "isolated";
  timeoutMs?: number;
}

export function createProvider(o: ProviderOptions = {}): LlmProvider {
  if (o.kind === "scripted") return new ScriptedProvider(demoScripts());
  const base = defaultClaudeOptions();
  return new ClaudeCliProvider({ ...base, model: o.model ?? base.model, profile: o.profile ?? base.profile, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) });
}
