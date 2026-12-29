// 課題の題を示す引用。評価役が記録から写し、課題を組み立てるときに記録と 1 字ずつ照らす（issue-finds.ts の quotedIn）。
import { z } from "zod";

/** しなかったこと。who が、書類かメール（to）を開かなかった・人（to）に連絡を送らなかった。before は、その前にしなかったと言う物を書いた行の事実。about は、送った連絡のどれにも無い言葉。 */
const UndoneSchema = z.object({ who: z.string(), did: z.enum(["open", "send"]), to: z.string().default(""), before: z.string().optional(), about: z.string().optional() });
export type Undone = z.infer<typeof UndoneSchema>;
/** fact は、その文を書いた・読んだ・話した行の事実。key は quote の中の決め手の言葉、lacks は、その物に無い言葉。 */
export const ShownSchema = z.object({ fact: z.string(), quote: z.string().default(""), key: z.string().optional(), lacks: z.string().optional(), undone: UndoneSchema.optional().catch(undefined) });
export type Shown = z.infer<typeof ShownSchema>;

/** 評価役への頼み方。title は、題の呼び名。 */
export const showsAsk = (title: string) => `${title}が言うことを、それだけ読めば分かるように示す、記録の中の文。書類・メール・声の中身と、席を離れてした仕事の名前から写す。1 つの書類・連絡に 1〜2 個、全部で 2〜5 個。
   - fact: その書類・連絡を書いた・送った・読んだ行にある、事実の id。
   - quote: そこに書いてある文を 1 字も変えずに写す。要る所だけを 10〜40 字で切り出す。言い換え・要約・「…」での省略をしない。
   - key: quote の中で、題の決め手になる所だけ（食い違う日付・数・名前、抜けた物の名前など）。quote にある字のまま、1 つだけ短く。
   - 食い違いなら、食い違う両方の文。作り直し・写しなら、前の物の文と後の物の文。待ちなら、頼んだ文と答えた文。順番や繰り返しの話なら、その順に起きたことの文を 1 つずつ。
   - 抜けなら、それを求めている文（決まり・依頼・元の資料）を quote で挙げ、さらに、抜けている書類の fact に lacks を付ける。lacks は、その書類のどこにも無い言葉を、求めている文にあるとおりに写す（1 語。quote は空でよい）。
   - ${title.trim()}が「開かなかった・確かめなかった」「送らなかった・知らせなかった」のように、しなかったことを言うなら、それも必ず 1 つ挙げる。quote は空にし、undone を付ける。記録で本当にそうだと確かめられないものは、使われない。
     - 書類かメールを開かなかった: {"fact":"その書類を書いた・見た行（無ければ、その書類を挙げている行）","quote":"","undone":{"who":"開かなかった人の id","did":"open","to":"その書類の場所か、メールの題","before":"開かないまま書いた物の、書いた行の事実の id"}}。前に自分で書いた書類を、書いた後に開き直さなかったときも、これで書く。
     - 人に連絡を送らなかった: {"fact":"送るはずの中身か、送る決まりが書いてある物の行","quote":"","undone":{"who":"送らなかった人の id","did":"send","to":"相手の id かアドレス"}}。ほかの用件の連絡は送っているときは、about に、送った連絡のどれにも無い言葉を 1 語添える（ほかの引用にあるとおりに写す）。ある物を書くまでに送らなかったことを言うなら、before も添える。`;

/** 空白と改行の違いを見ずに、文の中の言葉の位置を探す。 */
export function wordsAt(text: string, quote: string): [number, number] | undefined {
  const at = [...text].length === text.length ? [...text].flatMap((c, i) => (/\s/.test(c) ? [] : [i])) : Array.from({ length: text.length }, (_, i) => i).filter((i) => !/\s/.test(text[i]));
  const key = quote.replace(/\s+/g, "");
  const i = at.map((k) => text[k]).join("").indexOf(key);
  return key && i >= 0 ? [at[i], at[i + key.length - 1] + 1] : undefined;
}
