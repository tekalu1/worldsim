// Claude API（Messages API）を直接呼ぶ LLM の口。CLI を 1 回ごとに起こさないぶん速い。
// SDK は使わない（呼ぶのは POST /v1/messages の 1 本だけ。依存を足さず、組み込む側に何も持ち込まない）。
// fetch ではなく node:https を使うのは、空いた接続を次の呼び出しまで保つため（手と手の間はブラウザーの操作で数秒以上空く）。
// 仕様: https://platform.claude.com/docs/en/api/messages/create と /api/errors 、単価: https://platform.claude.com/docs/en/about-claude/pricing
import http from "node:http";
import https from "node:https";
import { zeroUsage, type LlmProvider, type LlmRequest, type LlmResult, type LlmUsage } from "./types.ts";

export const API_VERSION = "2026-10-21";
export const DEFAULT_BASE_URL = "https://api.anthropic.com";

/** claude CLI と同じ短い名前（WORLDSIM_LLM_MODEL などで使う）を API のモデル ID にする。 */
const ALIASES: Record<string, string> = {
  haiku: "claude-haiku-5-5",
  sonnet: "claude-sonnet-5-6",
  opus: "claude-opus-5-6",
  fable: "claude-fable-5-2",
};
export const resolveModel = (m: string): string => ALIASES[m] ?? m;

/** 100 万トークンあたりの米ドル。 */
interface Rates {
  input: number;
  write5m: number;
  write1h: number;
  read: number;
  output: number;
}
const rates = (input: number, write5m: number, write1h: number, read: number, output: number): Rates => ({ input, write5m, write1h, read, output });

/** 2026-12-25 に公式の単価のページで確かめた値。long は、入力（キャッシュの読み書きを含む）が 10 万トークンを超える呼び出しの単価。 */
export const PRICES: Record<string, Rates & { long?: Rates }> = {
  "claude-fable-5-2": rates(8, 10, 16, 0.2, 40),
  "claude-opus-5-6": rates(4, 5, 8, 0.2, 20),
  "claude-opus-5-5": rates(4, 5, 8, 0.2, 20),
  "claude-sonnet-5-6": rates(2, 2.5, 4, 0.1, 10),
  "claude-sonnet-5-5": rates(2, 2.5, 4, 0.1, 10),
  "claude-haiku-5-5": { ...rates(0.1, 0.125, 0.2, 0.01, 0.5), long: rates(0.5, 0.625, 1, 0.05, 2.5) },
  "claude-haiku-4-5": rates(1, 1.25, 2, 0.1, 5),
};
/** 考えるのを止められる（thinking: disabled を受ける）モデル。ほかに送ると 400 になる。 */
const CAN_DISABLE_THINKING = new Set(["claude-haiku-5-5", "claude-haiku-4-5"]);
const baseModel = (m: string) => m.replace(/-\d{8}$/, "");

export interface ApiUsageRaw {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation?: { ephemeral_1h_input_tokens?: number } | null;
  inference_geo?: string | null;
}

export function apiCostUsd(model: string, u: ApiUsageRaw): number {
  const p = PRICES[baseModel(model)];
  if (!p) throw new Error(`単価が分からないモデル: ${model}（src/llm/anthropic.ts の PRICES に足す）`);
  const input = u.input_tokens ?? 0;
  const write = u.cache_creation_input_tokens ?? 0;
  const write1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const read = u.cache_read_input_tokens ?? 0;
  const r = p.long && input + write + read > 100_000 ? p.long : p;
  const usd = (input * r.input + (write - write1h) * r.write5m + write1h * r.write1h + read * r.read + (u.output_tokens ?? 0) * r.output) / 1e6;
  return u.inference_geo === "us" ? usd * 1.1 : usd;
}

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

export interface AnthropicOptions {
  apiKey: string;
  model: string;
  baseUrl: string;
  /** 1 回の送信を待つ上限。超えたら送り直さずに誤りにする。 */
  timeoutMs: number;
  maxTokens: number;
  /** 429・529・5xx・接続の失敗で送り直す回数。 */
  maxRetries: number;
  /** 省くとモデルの既定。 */
  effort?: Effort;
  /** off = 考えさせない（受けるモデルだけ。ほかはそのまま）。省くとモデルの既定。 */
  thinking?: "off";
  /** 待ち（試験で差し替える）。 */
  sleep?: (ms: number) => Promise<void>;
}

/** WORLDSIM_ANTHROPIC_API_KEY、無ければ ANTHROPIC_API_KEY。 */
export function apiKeyFromEnv(env: Record<string, string | undefined> = process.env): string | undefined {
  return env.WORLDSIM_ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_API_KEY?.trim() || undefined;
}

/** retry-after がこれより長いときは、待たずに諦める（早く送り直すことはしない）。 */
const MAX_RETRY_AFTER_SEC = 120;

const httpAgent = new http.Agent({ keepAlive: true });
const httpsAgent = new https.Agent({ keepAlive: true });

// プロセス内で共有。制限が分かるまでは並列数を固定しない。
// 同時に送った一群の拒否で何度も半減しないよう、送信時の世代を照合する。
let active = 0, limit = Infinity, generation = 0, successes = 0;
const queue: (() => void)[] = [];
function admit() {
  while (active < limit && queue.length) queue.shift()!();
}

async function send(url: URL, headers: Record<string, string>, body: string, timeout: number, signal?: AbortSignal) {
  await new Promise<void>(resolve => {
    queue.push(() => { active++; resolve(); });
    admit();
  });
  const epoch = generation, parallel = active;
  try {
    const reply = await post(url, headers, body, timeout, signal);
    if (epoch === generation) {
      if (congested(reply)) {
        limit = Math.max(1, Math.floor(Math.min(limit, parallel) / 2));
        generation++;
        successes = 0;
      } else if (reply.status === 200 && ++successes >= limit) {
        limit++;
        successes = 0;
      }
    }
    return reply;
  } finally {
    active--;
    admit();
  }
}

function congested(r: HttpReply) {
  return r.status === 429 && r.headers["x-should-retry"] !== "false" &&
    /concurren/i.test(r.body) && !r.body.includes("enforced_spend_limit_reached");
}

class RequestTimeout extends Error {}

interface HttpReply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function post(url: URL, headers: Record<string, string>, body: string, timeoutMs: number, signal?: AbortSignal): Promise<HttpReply> {
  const secure = url.protocol === "https:";
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request(url, { method: "POST", headers: { ...headers, "content-length": String(Buffer.byteLength(body)) }, agent: secure ? httpsAgent : httpAgent, signal }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d: Buffer) => chunks.push(d));
      res.on("error", fail);
      res.on("end", () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") });
      });
    });
    const fail = (e: Error) => {
      clearTimeout(timer);
      reject(e);
    };
    const timer = setTimeout(() => {
      fail(new RequestTimeout());
      req.destroy();
    }, timeoutMs);
    req.on("error", fail);
    req.end(body);
  });
}

export function buildRequestBody(opts: Pick<AnthropicOptions, "model" | "maxTokens" | "effort" | "thinking">, req: Pick<LlmRequest, "system" | "prompt" | "images" | "responseSchema">): Record<string, unknown> {
  const content: unknown[] = [{ type: "text", text: req.prompt }];
  for (const image of req.images ?? []) content.push({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } });
  return {
    model: opts.model,
    max_tokens: opts.maxTokens,
    // 変わらない system（人物の設定・操作の一覧）の終わりにキャッシュの区切りを置く。毎回変わる prompt はその後ろ。
    // 最小の長さ（5.x は 512 トークン）に届かなければ、誤りにはならずキャッシュされないだけ。
    ...(req.system ? { system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }] } : {}),
    messages: [{ role: "user", content }],
    ...(opts.thinking === "off" && CAN_DISABLE_THINKING.has(baseModel(opts.model)) ? { thinking: { type: "disabled" } } : {}),
    // https://platform.claude.com/docs/en/build-with-claude/structured-outputs
    ...(opts.effort || req.responseSchema ? { output_config: {
      ...(opts.effort ? { effort: opts.effort } : {}),
      ...(req.responseSchema ? { format: { type: "json_schema", schema: req.responseSchema } } : {}),
    } } : {}),
  };
}

export class AnthropicProvider implements LlmProvider {
  readonly name: string;
  // # の欄は JSON.stringify や console.log に出ない（鍵を記録に混ぜない）
  readonly #apiKey: string;
  readonly #opts: Omit<AnthropicOptions, "apiKey">;
  readonly #url: URL;

  constructor(options: AnthropicOptions) {
    const { apiKey, ...rest } = options;
    if (!apiKey) throw new Error("Claude API の鍵が無い（WORLDSIM_ANTHROPIC_API_KEY か ANTHROPIC_API_KEY）");
    // 改行などが混じると、Node の誤りの文にヘッダーの値（鍵）が出る
    if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new Error("Claude API の鍵に使えない文字（空白・改行・全角など）が混じっている");
    this.#apiKey = apiKey;
    this.#opts = { ...rest, model: resolveModel(rest.model) };
    if (!PRICES[baseModel(this.#opts.model)]) throw new Error(`単価が分からないモデル: ${this.#opts.model}（費用の上限が効かなくなるので使わない。src/llm/anthropic.ts の PRICES に足す）`);
    this.#url = new URL("v1/messages", this.#opts.baseUrl.replace(/\/*$/, "/"));
    const tuned = [this.#opts.effort && `effort=${this.#opts.effort}`, this.#opts.thinking === "off" && CAN_DISABLE_THINKING.has(baseModel(this.#opts.model)) && "thinking=off"].filter(Boolean);
    this.name = ["claude-api", this.#opts.model, ...tuned].join(":");
  }

  /** 誤りの文に鍵を残さない（中継が返事に鍵を写すことがある）。切り詰める前に消す。 */
  #clean(s: string): string {
    return s.split(this.#apiKey).join("[鍵]").slice(0, 400);
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    const t0 = Date.now();
    const o = this.#opts;
    const pause = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const { signal } = req;
    const sleep = async (ms: number) => {
      let wake = () => {};
      const stopped = new Promise<void>((r) => (wake = r));
      signal?.addEventListener("abort", wake, { once: true });
      await Promise.race([pause(ms), stopped]);
      signal?.removeEventListener("abort", wake);
    };
    const body = JSON.stringify(buildRequestBody(o, req));
    const headers = { authorization: `Bearer ${this.#apiKey}`, "anthropic-version": API_VERSION, "content-type": "application/json" };
    const failed = (error: string, apiMs?: number): LlmResult => ({ text: "", usage: zeroUsage(), costUsd: 0, wallMs: Date.now() - t0, apiMs, error: this.#clean(error) });

    let delayed = 0;
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) return failed("中止された");
      const tried = attempt ? `（${attempt + 1} 回送った）` : "";
      const backoff = Math.min(500 * 2 ** attempt, 8000) * (1 - Math.random() / 4);
      const sent = Date.now();
      let res: HttpReply;
      try {
        res = await send(this.#url, headers, body, o.timeoutMs, signal);
      } catch (e) {
        if (signal?.aborted) return failed("中止された");
        // 時間切れは送り直さない（向こうで処理が進んで、二重に払うことがある）
        if (e instanceof RequestTimeout) return failed(`Claude API が ${o.timeoutMs}ms で返事をしない${tried}`, Date.now() - sent);
        if (attempt < o.maxRetries) {
          await sleep(backoff);
          continue;
        }
        return failed(`Claude API に接続できない: ${(e as Error).message}${tried}`);
      }
      const apiMs = Date.now() - sent;
      let json: any = null;
      try {
        json = JSON.parse(res.body);
      } catch {
      }
      if (res.status === 200) {
        if (!json || !Array.isArray(json.content)) return failed(`Claude API の返事が読めない: ${res.body.slice(0, 200)}`, apiMs);
        return this.#result(json, Date.now() - t0, apiMs);
      }
      const wait = this.#retryWait(res, json, backoff);
      if (wait !== null && congested(res)) {
        // 別プロセスの再送ともずらす。待ち時間の合計は最大 4 分（同じプロセスの中の順番待ちは数えない）。
        const delay = Math.max(wait, backoff) + Math.random() * backoff;
        if (delayed + delay <= 240_000) {
          delayed += delay;
          await sleep(delay);
          continue;
        }
      } else if (wait !== null && attempt < o.maxRetries) {
        await sleep(wait);
        continue;
      }
      const detail = json?.error ? `${json.error.type}: ${json.error.message}` : res.body.slice(0, 200);
      const id = res.headers["request-id"];
      return failed(`Claude API ${res.status} ${detail}${id ? ` (request-id: ${String(id)})` : ""}${tried}`, apiMs);
    }
  }

  /** 送り直すまで待つミリ秒。送り直さないなら null。 */
  #retryWait(res: HttpReply, json: any, backoff: number): number | null {
    const should = res.headers["x-should-retry"];
    if (should === "false") return null;
    // 月の使用上限の 429 は、待っても直らない
    if (json?.error?.details?.error_code === "enforced_spend_limit_reached") return null;
    if (should !== "true" && !([408, 409, 429].includes(res.status) || res.status >= 500)) return null;
    const after = Number(res.headers["retry-after"] ?? NaN);
    if (!Number.isFinite(after) || after < 0) return backoff;
    return after <= MAX_RETRY_AFTER_SEC ? after * 1000 : null;
  }

  #result(json: any, wallMs: number, apiMs: number): LlmResult {
    const u: ApiUsageRaw = json.usage ?? {};
    const usage: LlmUsage = {
      inputTokens: u.input_tokens ?? 0,
      outputTokens: u.output_tokens ?? 0,
      cacheCreationTokens: u.cache_creation_input_tokens ?? 0,
      cacheReadTokens: u.cache_read_input_tokens ?? 0,
    };
    const text = json.content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("");
    const stop: string = json.stop_reason ?? "";
    const error =
      stop === "refusal"
        ? "Claude API が返事を断った（refusal）"
        : stop === "max_tokens" || stop === "model_context_window_exceeded"
          ? `Claude API の返事が途中で切れた（${stop}）`
          : undefined;
    return { text, usage, costUsd: apiCostUsd(this.#opts.model, u), wallMs, apiMs, error };
  }
}
