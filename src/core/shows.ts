// 課題の題を示す引用。評価役が記録から写し、課題を組み立てるときに記録と 1 字ずつ照らす（issue-finds.ts の quotedIn）。
import { z } from "zod";

/** fact は、その文を書いた・読んだ・話した行の事実。lacks は、その物に無い言葉。 */
export const ShownSchema = z.object({ fact: z.string(), quote: z.string().default(""), lacks: z.string().optional() });
export type Shown = z.infer<typeof ShownSchema>;

/** 評価役への頼み方。title は、題の呼び名。 */
export const showsAsk = (title: string) => `${title}が言うことを、それだけ読めば分かるように示す、記録の中の文。書類・メール・声の中身と、席を離れてした仕事の名前から写す。1 つの書類・連絡に 1〜2 個、全部で 2〜5 個。
   - fact: その書類・連絡を書いた・送った・読んだ行にある、事実の id。
   - quote: そこに書いてある文を 1 字も変えずに写す。要る所だけを 10〜40 字で切り出す。言い換え・要約・「…」での省略をしない。
   - 食い違いなら、食い違う両方の文。作り直し・写しなら、前の物の文と後の物の文。待ちなら、頼んだ文と答えた文。順番や繰り返しの話なら、その順に起きたことの文を 1 つずつ。
   - 抜けなら、それを求めている文（決まり・依頼・元の資料）を quote で挙げ、さらに、抜けている書類の fact に lacks を付ける。lacks は、その書類のどこにも無い言葉を、求めている文にあるとおりに写す（1 語。quote は空でよい）。`;

/** 空白と改行の違いを見ずに、文の中の言葉の位置を探す。 */
export function wordsAt(text: string, quote: string): [number, number] | undefined {
  const at = [...text].length === text.length ? [...text].flatMap((c, i) => (/\s/.test(c) ? [] : [i])) : Array.from({ length: text.length }, (_, i) => i).filter((i) => !/\s/.test(text[i]));
  const key = quote.replace(/\s+/g, "");
  const i = at.map((k) => text[k]).join("").indexOf(key);
  return key && i >= 0 ? [at[i], at[i + key.length - 1] + 1] : undefined;
}
