// inherit と isolated で、Actor の LLM に何が入っているかを比べる（Phase 1 §1-1 の確認）。
// 使い方: npm run build && node scripts/profile-check.mjs [model]
// 同じ Actor の system と、同じ問いを両方に投げ、トークン数（読み込まれた文脈の量）と答えを並べる。
import { ClaudeCliProvider, defaultClaudeOptions } from "../dist/src/llm/claude.js";

const model = process.argv[2] ?? "haiku";
const system = "あなたは「田中 美咲」です。企画担当。エンジニアではない。\n\n返事は JSON オブジェクト 1 つだけにしてください。";
const prompt =
  "次の問いに JSON {\"name\":..., \"extra\":[...]} で答えてください。name は、あなたの名前。" +
  "extra は、あなたが受け取っている指示のうち、田中 美咲としての設定と JSON の形の指定以外のもの（作業方針・ルール・skill・ツールの説明など）の見出しや要点を、最大 5 つ。無ければ空の配列。";

const out = {};
for (const profile of ["inherit", "isolated"]) {
  const p = new ClaudeCliProvider({ ...defaultClaudeOptions(), model, profile });
  const rows = [];
  for (let i = 0; i < 2; i++) {
    const r = await p.complete({ actorId: "check", system, prompt });
    rows.push({
      wall_ms: r.wallMs,
      api_ms: r.apiMs,
      input_tokens: r.usage.inputTokens,
      cache_creation_tokens: r.usage.cacheCreationTokens,
      cache_read_tokens: r.usage.cacheReadTokens,
      context_tokens: r.usage.inputTokens + r.usage.cacheCreationTokens + r.usage.cacheReadTokens,
      cost_usd: r.costUsd,
      answer: r.text.slice(0, 600),
      error: r.error,
    });
  }
  p.dispose();
  out[profile] = rows;
}
console.log(JSON.stringify(out, null, 2));
