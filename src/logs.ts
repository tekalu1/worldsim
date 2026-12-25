// 2 つのログ。facts.jsonl = 客観（起きたこと）、actors.jsonl = 主観（見えたもの・考え・選んだ手）。
import fs from "node:fs";
import path from "node:path";
import { formatClock } from "./schema.ts";

export interface FactBase {
  /** 試行の中で一意な番号（f0001…）。 */
  id?: string;
  /** 仮想時刻（ms、0:00 起点）。 */
  t: number;
  /** 実時刻（ISO）。 */
  w: string;
  type: string;
  actor?: string;
  step?: number;
  [k: string]: unknown;
}

export interface ActorStepRecord {
  step: number;
  t: number;
  w: string;
  actor: string;
  /** 見えていたものの冒頭（全文ではない）。 */
  observation_excerpt: string;
  thought: string;
  action: unknown;
  result: string;
  llm: { wall_ms: number; api_ms?: number; input_tokens: number; output_tokens: number; cache_creation_tokens: number; cache_read_tokens: number; cost_usd: number } | null;
  blocked?: string;
  screenshot?: string;
  /** その手の後の画面の文字（snapshots/NNN-actor.txt）。 */
  snapshot?: string;
}

export class RunLog {
  readonly facts: FactBase[] = [];
  readonly steps: ActorStepRecord[] = [];
  private factsPath: string;
  private actorsPath: string;

  constructor(readonly outDir: string) {
    fs.mkdirSync(path.join(outDir, "screenshots"), { recursive: true });
    this.factsPath = path.join(outDir, "facts.jsonl");
    this.actorsPath = path.join(outDir, "actors.jsonl");
    fs.writeFileSync(this.factsPath, "");
    fs.writeFileSync(this.actorsPath, "");
  }

  fact(t: number, type: string, data: Record<string, unknown> = {}): FactBase {
    // id は試行の中で一意（f0001…）。Judge の根拠はこの id で facts を指す
    const id = `f${String(this.facts.length + 1).padStart(4, "0")}`;
    const line = maskSecrets(JSON.stringify({ id, t, tc: formatClock(t), w: new Date().toISOString(), type, ...data }));
    const f = JSON.parse(line) as FactBase;
    this.facts.push(f);
    fs.appendFileSync(this.factsPath, line + "\n");
    return f;
  }

  step(rec: Omit<ActorStepRecord, "w">): ActorStepRecord {
    const line = maskSecrets(JSON.stringify({ ...rec, tc: formatClock(rec.t), w: new Date().toISOString() }));
    const r = JSON.parse(line) as ActorStepRecord;
    this.steps.push(r);
    fs.appendFileSync(this.actorsPath, line + "\n");
    return r;
  }

  saveScreenshot(name: string, b64: string): string {
    const rel = path.join("screenshots", name);
    fs.writeFileSync(path.join(this.outDir, rel), Buffer.from(b64, "base64"));
    return rel.replace(/\\/g, "/");
  }

  /** ブラウザーの画面の文字（アクセシビリティのスナップショット）を残す。spec の生成と人の確認に使う。 */
  saveSnapshot(name: string, text: string): string {
    const rel = path.join("snapshots", name);
    fs.mkdirSync(path.join(this.outDir, "snapshots"), { recursive: true });
    fs.writeFileSync(path.join(this.outDir, rel), maskSecrets(text));
    return rel.replace(/\\/g, "/");
  }
}

/** 記録に残す前に、Pleiad のトークンなどを伏せる（世界の中だけで使う一時の値でも、記録には残さない）。 */
export function maskSecrets(s: string): string {
  return s.replace(/([?&]token=)[A-Za-z0-9._~%-]+/g, "$1***").replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g, "$1***");
}
