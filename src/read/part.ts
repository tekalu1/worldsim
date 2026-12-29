// 読み手が返す形。どの種類も、場所の付いた部分の並びにする。後の段は種類を見ない。
import type { Place, UnreadCode } from "../core/intake.ts";

export interface Part {
  text: string;
  /** 場所（「3 ページ」「シート「在庫」 B3」）。無ければ、文字の頭から数えた行だけで指す。 */
  at?: string;
  /** 場所の中の何行目かも出す。 */
  line?: true;
  /** 前のやり取りの引用。中の行（詰めた文字）が全部ほかの資料にあれば、二重になるので外す。 */
  quoted?: string[];
  /** 文字の代わりに、AI に写させる画像の印。text は、写すまで空。 */
  picture?: string;
}
export interface Picture { data: string; mediaType: "image/jpeg" | "image/png" | "image/webp" | "image/gif" }

/** 種類ごとの読み手。 */
export interface ReadModule {
  read(bytes: Buffer): Promise<Part[]> | Part[];
  /** picture の印から、AI に見せる画像を作る。 */
  picture?(bytes: Buffer, ref: string): Promise<Picture>;
}

/** 読めない理由。message は「理由。次にすること」。 */
export class UnreadError extends Error {
  readonly code: UnreadCode;
  constructor(code: UnreadCode, message: string) {
    super(message);
    this.code = code;
  }
}
export const locked = () => new UnreadError("locked", "パスワードが付いている。外して保存し直した物を入れる");
export const broken = () => new UnreadError("broken", "壊れているか、途中で切れている。元のファイルを開けるか確かめて、入れ直す");
export const tooBig = (why: string) => new UnreadError("too_big", `大きすぎる（${why}）。要る所だけに分けて入れる`);
export const unlike = () => new UnreadError("kind", "名前と中身の種類が違う。元のアプリで開いて、保存し直した物を入れる");
export const old = () => new UnreadError("old", "古い形。新しい形で保存し直す");

/** AI が写した文字の場所。 */
export const copiedAt = "AI が写した文字の";

/** 部分をつないで、1 つの文字と場所の印にする。 */
export function joinParts(parts: Part[]): { text: string; places: Place[] } {
  let text = "";
  const places: Place[] = [];
  for (const p of parts) {
    const last = places.at(-1);
    if (p.text && (p.at !== undefined || last) && !(last && last.at === (p.at ?? "") && last.line === p.line)) places.push({ from: text.length, at: p.at ?? "", ...(p.line || p.at === undefined ? { line: true } : {}) });
    text += p.text;
  }
  return { text, places };
}

/** 中の資料の場所の前に、外の場所を付ける。 */
export const within = (at: string, parts: Part[]): Part[] => parts.map((p) => (p.at === undefined ? { ...p, at, line: true } : { ...p, at: `${at} ${p.at}` }));

/** 空白と引用の印を除いて比べる。 */
export const squeeze = (s: string) => s.replace(/^[\s>|]+/gm, "").replace(/\s+/g, "");

/** 引用された前のやり取りのうち、元の発言がもう資料にある物を外す。元が無ければ、そこにしか無い話なので残す。 */
export function dropRepeats(files: Part[][]): Part[][] {
  if (!files.some((ps) => ps.some((p) => p.quoted))) return files;
  const said = files.map((ps) => ps.filter((p) => !p.quoted).map((p) => squeeze(p.text)).join("\n")).join("\n");
  const seen = new Set<string>();
  return files.map((ps) => ps.filter((p) => {
    if (!p.quoted) return true;
    const key = p.quoted.join("\n");
    // 同じ引用が 2 つのメールに残っていれば、初めの 1 つだけにする
    if (seen.has(key) || p.quoted.every((l) => said.includes(l))) return false;
    seen.add(key);
    return true;
  }));
}
