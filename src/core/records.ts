// 2 つのログ。facts.jsonl = 客観（起きたこと）、actors.jsonl = 主観（見えたもの・考え・選んだ手）。
import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { Pace } from "./pace.ts";
import { formatClock } from "./schema.ts";
import type { RecordStore } from "./store.ts";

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

/** 省略前の行または文字の範囲。終端が分からない場合は null。 */
export interface Omission {
  unit: "line" | "char";
  start: number;
  end: number | null;
}
export interface ObservationRecord {
  /** 秘密を伏せた全文の SHA-256。 */
  blob: string;
  screen?: { url: string; start: number; end: number };
  heard?: string[];
  resultOf?: number;
  /** 分岐前の読み出しでは、親の手番号をこの試行で使わない。 */
  carried?: { kind: "mail" | "file" | "app"; object: string };
  result?: [number, number];
  omitted?: Omission[];
}

export interface ActorStepRecord {
  step: number;
  /** 手を終えた時刻（メール・ファイル・発言が相手に届く時刻）。 */
  t: number;
  /** 手に取りかかった時刻（前の結果を読み始めた時刻）。 */
  began?: number;
  /** began から t までの、人の時間の内訳と量。 */
  pace?: Pace;
  w: string;
  actor: string;
  /** 見えていたものの冒頭（全文ではない）。 */
  observation_excerpt: string;
  observation?: ObservationRecord;
  /** 操作の返事の全文の SHA-256。 */
  response?: string;
  thought: string;
  action: unknown;
  result: string;
  llm: { wall_ms: number; api_ms?: number; input_tokens: number; output_tokens: number; cache_creation_tokens: number; cache_read_tokens: number; cost_usd: number } | null;
  blocked?: string;
  screenshot?: string;
  /** その手の後の画面の文字（snapshots/NNN-actor.txt）。 */
  snapshot?: string;
}

/** 組み込みの記録も文字列のまま持ち出せるよう圧縮後に符号化する。 */
export function readBlob(store: RecordStore, blob: string): string | undefined {
  if (!/^[a-f0-9]{64}$/.test(blob)) return;
  const data = store.readText(`blobs/${blob}`);
  if (!data) return;
  try {
    const [encoded, snapshot] = data.split(":");
    const dictionary = snapshot && snapshotPath.test(snapshot) ? store.readBytes(snapshot) : undefined;
    const bytes = inflateRawSync(Buffer.from(encoded, "base64"), { dictionary });
    if (fingerprint(bytes) === blob) return bytes.toString("utf8");
  } catch { /* 欠落として扱う */ }
}

const snapshotPath = /^snapshots\/\d+-[a-z0-9_-]+\.txt$/;
const fingerprint = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

export class RunLog {
  readonly facts: FactBase[] = [];
  readonly steps: ActorStepRecord[] = [];

  constructor(
    readonly store: RecordStore,
    /** 事実を 1 件書くたびに呼ぶ（進み具合を外へ出す）。 */
    private readonly onFact?: (f: FactBase) => void,
  ) {
    store.write("facts.jsonl", "");
    store.write("actors.jsonl", "");
    store.ensureDir?.("screenshots");
  }

  fact(t: number, type: string, data: Record<string, unknown> = {}): FactBase {
    // id は試行の中で一意（f0001…）。Judge の根拠はこの id で facts を指す
    const id = `f${String(this.facts.length + 1).padStart(4, "0")}`;
    const line = maskSecrets(JSON.stringify({ id, t, tc: formatClock(t), w: new Date().toISOString(), type, ...data }));
    const f = JSON.parse(line) as FactBase;
    this.facts.push(f);
    this.store.append("facts.jsonl", line + "\n");
    this.onFact?.(f);
    return f;
  }

  step(rec: Omit<ActorStepRecord, "w">): ActorStepRecord {
    const line = maskSecrets(JSON.stringify({ ...rec, tc: formatClock(rec.t), w: new Date().toISOString() }));
    const r = JSON.parse(line) as ActorStepRecord;
    this.steps.push(r);
    this.store.append("actors.jsonl", line + "\n");
    return r;
  }

  blob(text: string, snapshot?: string): string {
    const data = Buffer.from(maskSecrets(text));
    const hash = fingerprint(data);
    if (!this.store.readText(`blobs/${hash}`)) {
      // 直前の画面を辞書にすると、観察の末尾にもう一度現れる同じ画面を短く表せる。
      const dictionary = snapshot && snapshotPath.test(snapshot) ? this.store.readBytes(snapshot) : undefined;
      const encoded = deflateRawSync(data, { dictionary }).toString("base64");
      this.store.write(`blobs/${hash}`, dictionary ? encoded + ":" + snapshot : encoded);
    }
    return hash;
  }

  saveScreenshot(name: string, b64: string): string {
    const rel = `screenshots/${name}`;
    this.store.write(rel, Buffer.from(b64, "base64"));
    return rel;
  }

  /** ブラウザーの画面の文字（アクセシビリティのスナップショット）を残す。spec の生成と人の確認に使う。 */
  saveSnapshot(name: string, text: string): string {
    const rel = `snapshots/${name}`;
    this.store.write(rel, maskSecrets(text));
    return rel;
  }
}

/** 記録に残す前に、対象アプリのトークンなどを伏せる（世界の中だけで使う一時の値でも、記録には残さない）。 */
export function maskSecrets(s: string): string {
  return s.replace(/([?&]token=)[A-Za-z0-9._~%-]+/g, "$1***").replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g, "$1***");
}
