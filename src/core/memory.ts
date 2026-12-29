import type { Action } from "./actions.ts";

export function recipients(to: string | string[]): string[] {
  return [to].flat().map(s => s.trim()).filter(Boolean);
}

function short(s: string, n: number): string {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > n ? line.slice(0, n) + "…" : line;
}

/** 本人の操作と、本人に見えた表示だけ。ボタンを押せても登録の成否は推測しない。 */
export function actionMemo(a: Action, before: string, after: string, result: string): string | undefined {
  switch (a.type) {
    case "send_mail": return `送信済 ${short(recipients(a.to).join(","), 48)} ${short(a.subject, 24)} ${short(a.body, 20)}`;
    case "say": return `発言→${short(a.to ?? "全員", 16)} ${short(a.text, 42)}（${short(result, 22)}）`;
    case "write_file": return "書込 " + short(a.path, 64);
    case "copy_file":
    case "move_file": return `${a.type === "copy_file" ? "コピー" : "移動"} ${short(a.src, 30)}→${short(a.dst, 36)}`;
    case "app": return `${short(a.name, 20)} 表示「${short(result, 48)}」`;
    case "pick_files": return "選んだファイル " + short([a.paths].flat().map(p => p.split("/").filter(Boolean).pop() ?? p).join("、"), 64);
    case "click":
    case "press": {
      const previous = before.split("\n");
      const notices = (s: string) => s.match(/^[ \t]*(?:- (?:alert|status)\b.*(?:\n[ \t]+- text: .*)?|［少し前に画面に出て.*)$/gm) ?? [];
      const prior = new Set(notices(before));
      const notice = notices(after).find(line => !prior.has(line));
      const label = a.type === "click"
        ? previous.find(l => l.includes(`[ref=${a.ref}]`))?.match(/button "([^"]+)"/)?.[1]
        : a.key;
      if (!notice && !label?.match(/登録|送信|保存|確定|更新|作成|提出|申請|submit|save|send/i)) return;
      const pressed = label ? `「${short(label, 22)}」を押した` : short(result, 28);
      return notice ? `${pressed} 表示「${short(notice, 48)}」` : pressed;
    }
  }
}

// Actor が実際に読んだメール・ファイルの「読んだ時点の控え」。
// 世界の側から内容を足したり修正したりはしない。Actor が read_mail / read_file で見た文字列だけを載せる。

export interface ReadMemoryEntry {
  kind: "mail" | "file";
  from?: string;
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
