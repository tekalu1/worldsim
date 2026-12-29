import { docker } from "./infra/docker.ts";
import { apiKeyFromEnv } from "./llm/anthropic.ts";
import { resolveProfile } from "./llm/claude.ts";
import { resolveLlmKind } from "./llm/index.ts";

/** イメージの取得や記録先の作成より先に、実行に必要な接続だけを確かめる。 */
export async function startupError(run?: { llm?: string; profile?: string; containers?: boolean }, check = docker): Promise<string | undefined> {
  if (run && resolveLlmKind(run.llm, resolveProfile(run.profile ?? process.env.WORLDSIM_LLM_PROFILE)) === "api" && !apiKeyFromEnv()) {
    return "Claude API の鍵がありません。環境変数 WORLDSIM_ANTHROPIC_API_KEY を設定するか、台本なら --llm scripted を指定してください。";
  }
  if (run?.containers === false) return;
  const version = await check(["version", "--format", "{{.Server.Version}}"], { timeoutMs: 15000 });
  if (version.code !== 0) {
    if (/ENOENT/i.test(version.stderr)) return "docker が見つかりません。Docker と Compose v2 以降をインストールしてください。";
    if (/permission denied|access is denied/i.test(version.stderr)) return "Docker に接続する権限がありません。実行ユーザーの権限を確認し、docker version で Server が出ることを確かめてください。";
    return "Docker に接続できません。Docker Desktop または Docker デーモンを起動し、docker version で Server が出ることを確かめてください。";
  }
  const compose = await check(["compose", "version"], { timeoutMs: 15000 });
  if (compose.code !== 0) return "Docker Compose v2 以降を導入し、docker compose version が通ることを確かめてください。";
}
