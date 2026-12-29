// アプリが立ち上がって画面が使えるまで、端末のブラウザーで開いて待つ。開けないまま人物を動かすと、
// 全員が「URL が開けない」で止まるだけの実走になる（費用と時間だけかかる）。
import type { WorkstationPort } from "../core/environment.ts";

/** 端末が画面を開いた結果（workstation/agent.mjs の sys.probe_screen）。 */
export interface ScreenProbe {
  status: number | null;
  /** 開けなかったときの理由（接続できない・時間切れなど）。 */
  error?: string;
  /** 画面に出ている文字の先頭。 */
  text: string;
  /** 読み込めなかった画面の部品（スクリプトとスタイル）。 */
  broken?: { url: string; status: number }[];
}

export interface ScreenExpect {
  /** 期待する状態の番号（省くと 200）。 */
  status?: number[];
  /** 画面の文字に出ているはずの一部。 */
  text?: string;
  /** そろうまで待つ上限（秒。省くと 1 回だけ見る）。 */
  timeout?: number;
}

const mask = (s: string) => s.replace(/token=[A-Za-z0-9._~%-]+/g, "token=***");
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** 画面が使える状態でなければ、何が返ったか。使えるなら null。 */
export function screenProblem(p: ScreenProbe, expect: ScreenExpect = {}, httpOnly = false): string | null {
  if (p.error || p.status === null) return `開けない（${mask(p.error ?? "応答が無い")}）`;
  const text = squash(p.text);
  const head = mask(text).slice(0, 80);
  if (!(expect.status ?? [200]).includes(p.status)) return `HTTP ${p.status}${head ? `「${head}」` : ""}`;
  if (p.broken?.length) return `画面の部品が読めない: ${p.broken.map((b) => `HTTP ${b.status} ${mask(b.url)}`).join(", ")}`;
  if (!text && !httpOnly) return `HTTP ${p.status} だが、画面に何も出ない`;
  if (expect.text && !text.includes(squash(expect.text))) return `画面に「${expect.text}」が出ない（出ているのは「${head}」）`;
  return null;
}

export interface WaitScreenOptions {
  /** 画面と別の準備確認用パスでは空の応答（204 など）も許す。 */
  httpOnly?: boolean;
  /** 立たないときに添える情報（アプリのログ）。 */
  details?: () => Promise<string>;
  pauseMs?: number;
  /** 中止の合図。 */
  signal?: AbortSignal;
}

/** 端末のブラウザーで url を開き、条件がそろうまで待つ。そろわなければ直し方を添えて投げる。人物のブラウザーの状態は変えない。 */
export async function waitScreen(ws: WorkstationPort, service: string, url: string, expect: ScreenExpect = {}, o: WaitScreenOptions = {}): Promise<void> {
  const deadline = Date.now() + (expect.timeout ?? 60) * 1000;
  let problem: string | null;
  for (;;) {
    const remaining = Math.max(1, Math.min(60_000, deadline - Date.now()));
    const r = await ws.call(o.httpOnly ? "sys.http" : "sys.probe_screen", { url, timeoutMs: remaining }, remaining);
    o.signal?.throwIfAborted();
    problem = r.ok ? screenProblem(r.result as ScreenProbe, expect, o.httpOnly) : `確かめられない（${mask(r.error?.message ?? "端末が返さない")}）`;
    if (!problem) return;
    const left = deadline - Date.now();
    if (!expect.timeout || left <= 0) break;
    await new Promise((done) => setTimeout(done, Math.min(left, o.pauseMs ?? 1000)));
    if (Date.now() >= deadline) break;
  }
  throw new Error(
    `サービス ${service} の画面が出ないので、人物を動かす前に止めました${expect.timeout ? `（${expect.timeout} 秒待った）` : ""}: ${mask(url)} → ${problem}\n` +
      "直し方: World の版（ref）か置き場（path）の画面が、そのままで開けるかを確かめてください。" +
      "準備に時間がかかるアプリは web.ready の timeout を延ばし、期待する画面が違うときは web.ready の status・text を直します。" +
      "画面のビルドが要る版の Pleiad は docker/pleiad.Dockerfile の最初の段が作ります。" +
      "--keep を付けて世界を残すと、docker logs でアプリの記録を読めます。" +
      (o.details ? await o.details() : ""),
  );
}
