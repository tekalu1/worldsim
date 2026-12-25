// 世界を立てた直後に、人が使うアプリの画面が開けるかを確かめる。開けないまま人物を動かすと、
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
  broken: { url: string; status: number }[];
}

const mask = (s: string) => s.replace(/token=[A-Za-z0-9._~%-]+/g, "token=***");

/** 画面が使える状態でなければ、何が返ったか。使えるなら null。 */
export function screenProblem(p: ScreenProbe): string | null {
  if (p.error || p.status === null) return `開けない（${mask(p.error ?? "応答が無い")}）`;
  const text = p.text.replace(/\s+/g, " ").trim().slice(0, 80);
  if (p.status !== 200) return `HTTP ${p.status}${text ? `「${text}」` : ""}`;
  if (p.broken.length) return `画面の部品が読めない: ${p.broken.map((b) => `HTTP ${b.status} ${mask(b.url)}`).join(", ")}`;
  if (!text) return "HTTP 200 だが、画面に何も出ない";
  return null;
}

/** 端末のブラウザーで url を開き、画面が出なければ直し方を添えて投げる。人物のブラウザーの状態は変えない。 */
export async function assertScreen(ws: WorkstationPort, service: string, url: string): Promise<void> {
  const r = await ws.call("sys.probe_screen", { url }, 60_000);
  const problem = r.ok ? screenProblem(r.result as ScreenProbe) : `確かめられない（${r.error?.message ?? "端末が返さない"}）`;
  if (!problem) return;
  throw new Error(
    `サービス ${service} の画面が出ないので、人物を動かす前に止めました: ${mask(url)} → ${problem}\n` +
      "直し方: World の版（ref）か置き場（path）の画面が、そのままで開けるかを確かめてください。" +
      "画面のビルドが要る版の Pleiad は docker/pleiad.Dockerfile の最初の段が作ります。" +
      "--keep を付けて世界を残すと、docker logs でアプリの記録を読めます。",
  );
}
