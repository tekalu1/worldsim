// Actor が実際に読んだメール・ファイルの「読んだ時点の控え」。
// 世界の側から内容を足したり修正したりはしない。Actor が read_mail / read_file で見た文字列だけを載せる。

export interface ReadMemoryEntry {
  kind: "mail" | "file";
  /** メールの id またはファイルのパス。 */
  key: string;
  /** 件名・差出人、またはパス。 */
  label: string;
  /** Actor に返った本文（長いものは途中まで）。 */
  content: string;
  /** 読んだ手・仮想時刻。 */
  step: number;
  t: number;
  /** 元の本文の全部が入っていない。 */
  truncated: boolean;
}

export interface ReadMemoryLimits {
  maxItems: number;
  maxItemChars: number;
  maxTotalChars: number;
}

export const READ_MEMORY_LIMITS: ReadMemoryLimits = {
  maxItems: 8,
  maxItemChars: 2400,
  maxTotalChars: 6000,
};

const clip = (s: string, n: number) => (s.length > n ? { text: s.slice(0, n), clipped: true } : { text: s, clipped: false });

export function readMemoryChars(entries: ReadMemoryEntry[]): number {
  return entries.reduce((n, e) => n + e.content.length, 0);
}

/** 同じものを読み直したら控えを新しい内容に替え、いちばん新しい位置へ動かす。合計が上限を超えたら古いものから落とす。 */
export function upsertReadMemory(entries: ReadMemoryEntry[], input: Omit<ReadMemoryEntry, "truncated" | "content"> & { content: string; truncated?: boolean }, limits: ReadMemoryLimits = READ_MEMORY_LIMITS): ReadMemoryEntry[] {
  const c = clip(input.content, limits.maxItemChars);
  const entry: ReadMemoryEntry = { ...input, content: c.text, truncated: Boolean(input.truncated) || c.clipped };
  const out = entries.filter((e) => !(e.kind === entry.kind && e.key === entry.key));
  out.push(entry);
  while (out.length > limits.maxItems || readMemoryChars(out) > limits.maxTotalChars) out.shift();
  return out;
}
