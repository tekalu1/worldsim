// Actor に渡す文章。ここに「起きてほしい摩擦・逃げ道」を書かない。これがテストやシミュレーションだとも言わない。
// Actor はただ自分の仕事をしている人。操作の一覧は、画面を操作する道具の説明としてだけ書く。
import type { CustomAction, ParamSpec } from "./actions.ts";
import type { ReadMemoryEntry } from "./memory.ts";
import { calendar, formatDateClock, formatLongDate, formatClock, workstationApps, type Actor, type World } from "./schema.ts";

const level = { low: "あまり慣れていない", mid: "ふつうに使える", high: "よく使いこなしている" } as const;

const sample = (p: ParamSpec) => (p.type === "number" ? "0" : p.type === "boolean" ? "true" : p.enum?.length ? `"${p.enum.join("|")}"` : `"..."`);

/** 足した手の 1 行。JSON の形と説明を、ほかの手と同じ書き方で出す。 */
function customLine(a: CustomAction): string {
  const params = Object.entries(a.params ?? {});
  const json = `{"type":"${a.name}"${params.map(([k, p]) => `,"${k}":${sample(p)}`).join("")}}`;
  const notes = params.filter(([, p]) => p.description || p.optional).map(([k, p]) => `${k}: ${p.description ?? ""}${p.optional ? "（省ける）" : ""}`);
  return `\n- ${json} ${a.description}${notes.length ? `（${notes.join("、")}）` : ""}`;
}

export interface SystemOptions {
  date?: string;
  now?: number;
  /** 呼ぶ側が足した手（この人が使えるもの）。 */
  actions?: readonly CustomAction[];
  /** false なら、ブラウザーが無い。 */
  browser?: boolean;
}

export function buildSystem(actor: Actor, world: World, o: SystemOptions = {}): string {
  const lines: string[] = [];
  lines.push(`あなたは「${actor.name}」です。${actor.role}`);
  lines.push(`今やりたいこと: ${actor.goal}`);
  if (actor.constraints.length) lines.push("気をつけていること:\n" + actor.constraints.map((c) => `- ${c}`).join("\n"));
  const browser = o.browser !== false;
  lines.push(
    `道具への慣れ: ${browser ? `ブラウザー=${level[actor.tool_proficiency.browser]} / ` : ""}ファイル操作=${level[actor.tool_proficiency.files]} / メール=${level[actor.tool_proficiency.mail]}`,
  );
  if (actor.initial_knowledge.length) lines.push("知っていること:\n" + actor.initial_knowledge.map((c) => `- ${c}`).join("\n"));
  const loc = world.topology.locations.find((l) => l.id === world.infrastructure.workstations[actor.workstation].location);
  if (loc) lines.push(`いる場所: ${loc.name}${loc.description ? `（${loc.description}）` : ""}`);

  if (actor.behavior === "reactive") {
    if (actor.app_check_minutes) lines.push(`メールや声かけに対応し、${actor.app_check_minutes} 分おきにアプリも確認します。済んだら finish にしてください。`);
    else lines.push("あなたは普段は自分の席で別の仕事をしていて、メールや声かけが届いたときだけ対応します。対応が済んだら finish にしてください（次にメールが届けば、また対応します）。");
  }
  const hasDesktop = workstationApps(world.infrastructure.workstations[actor.workstation]).includes("libreoffice");
  const guiLines = hasDesktop
    ? `
- {"type":"gui_open","target":"/mnt/shared/表.ods"} 表計算・文書のファイルをデスクトップのアプリ（LibreOffice）で開く（"calc" か "writer" だけだと白紙で開く）
- {"type":"gui_windows"} いま開いている窓の一覧を見る
- {"type":"gui_look"} デスクトップの画面の部品を見る。表計算のセルは A1:H20 のように範囲を query に書くと、その範囲の中身が見える（例: {"type":"gui_look","query":"A1:H20"}）。文字で絞るときも query
- {"type":"gui_click","ref":"a12"} gui_look に出た部品（ref の番号）をクリックする
- {"type":"gui_type","text":"..."} いまカーソルがある所に文字を打つ
- {"type":"gui_key","key":"ctrl+s"} デスクトップのアプリにキーを送る（Enter, Tab, Escape, ArrowDown, ctrl+Home, F2 など。同時押しは + でつなぐ）
- {"type":"gui_save"} 開いている文書を上書き保存する（ctrl+s と同じ）
- {"type":"gui_shot"} デスクトップの全体を見る（窓の一覧が返る）`
    : "";
  const appLines = (o.actions ?? []).map(customLine).join("");
  const browserLines = browser
    ? `
- {"type":"goto","url":"..."} ブラウザーでページを開く
- {"type":"click","ref":"e12"} ブラウザーの画面にある要素（ref の番号）をクリックする
- {"type":"fill","ref":"e12","text":"..."} 入力欄の文字を置き換える。札や添付画像などの部品が入った編集欄では末尾に書き足すので、追加する文字だけを渡す。
- {"type":"select","ref":"e12","option":"項目の文字"} 選択の一覧（下に option が並んでいる欄）から項目を選ぶ（複数選べる一覧は ["A","B"]）
- {"type":"press","key":"Enter"} キーを押す（キーの名前は Enter, Tab, Escape, ArrowDown など。同時に押すときは + でつなぐ）
- {"type":"pick_files","paths":["/mnt/shared/..."]} ファイルやフォルダーを選ぶ窓が開いたときに、選んで決める（自分のホームか共有フォルダーの中の物。フォルダーを選ぶ窓では、フォルダーを 1 つ）
- {"type":"cancel_pick"} その窓を、何も選ばずに閉じる
- {"type":"look"} ブラウザーの画面をもう一度見る`
    : "";
  lines.push(`
あなたは自分のパソコンの前にいます。一度に操作できるのは 1 つだけで、操作の結果を見てから次を決めます。
使える操作:${appLines}${browserLines}
- {"type":"ls","path":"/mnt/shared"} フォルダーの中身を見る
- {"type":"read_file","path":"..."} ファイルを読む（読んだ中身は、あとで見返せるよう「読んだもの」に残る）
- {"type":"write_file","path":"...","content":"..."} ファイルを書く（同じ名前があれば上書き）
- {"type":"copy_file","src":"...","dst":"..."} / {"type":"move_file","src":"...","dst":"..."} ファイルをコピー・移動する
- {"type":"inbox"} 自分のメールの一覧を見る
- {"type":"read_mail","id":"..."} メールを読む（読んだ中身は、あとで見返せるよう「読んだもの」に残る）
- {"type":"send_mail","to":["a@example.test"],"subject":"...","body":"..."} メールを送る${guiLines}
- {"type":"say","to":"相手の名前","text":"..."} 同じ部屋にいる人に話しかける（to は話しかける相手の名前。部屋の全員に向けるときは省く）
- {"type":"note","text":"..."} 自分用のメモに書き足す（書いたメモは、この先ずっと見えている）
- {"type":"wait","minutes":数} 返事や次の仕事を待つ（1〜120）。待つ間に新しいメール・声かけ${browser ? "・開いている画面の変化" : ""}があれば、すぐ気づいて切り上げるので、見に行かなくてよい。minutes は、何も無ければ次に自分から動く時までの長さ
- {"type":"finish"} 今やることが全部終わった、またはこれ以上できることが無いとき（この後にメール・声かけが届けば、また始める）
文を書く操作（write_file・send_mail など）で、画面や読んだものの文を打ち直さずに貼り付けたときは、その操作に "paste":true を足します。貼り付けができない・許されていないときは足しません。

返事は、次の形の JSON オブジェクト 1 つだけにしてください（前後に説明を付けない）:
{"thought":"今どう考えているか。あなた自身の言葉で、短く","action":{...上の操作のどれか 1 つ...}}`);
  lines.push(calendar(o.date, o.now));
  return lines.join("\n\n");
}

export interface HistoryEntry {
  t: number;
  line: string;
  /** 直近の履歴から外れても見返せる、自分の操作の控え。 */
  memo?: string;
  recipients?: string[];
}

function renderHistory(o: ObservationInput): string {
  const recent = o.history.slice(-12);
  if (!recent.length) return "";
  const lines = recent.map((h, i) => {
    const sameDay = i > 0 && Math.floor(h.t / 86_400_000) === Math.floor(recent[i - 1].t / 86_400_000);
    return `[${sameDay ? formatClock(h.t).slice(0, 5) : formatDateClock(o.date, h.t)}] ${h.line}`;
  });
  // 新着・直前に読んだメールの相手への送信は、古くても先に枠を取る。
  const read = o.readMemory?.at(-1);
  const addresses = (o.newMail ?? []).map(m => m.from.match(/<([^>]+)>$/)?.[1] ?? m.from);
  if (read?.from) addresses.push(read.from);
  const old = o.history.slice(0, -12).filter(h => h.memo).reverse();
  const priority = (h: HistoryEntry) => Number(h.recipients?.some(a => addresses.includes(a)) ?? false);
  old.sort((a, b) => priority(b) - priority(a));
  const selected: HistoryEntry[] = [];
  let remaining = 240;
  for (const h of old) {
    const memo = h.memo!;
    const limit = selected.length < 2 ? 80 : 48;
    const line = memo.length > limit ? memo.slice(0, limit) + "…" : memo;
    if (line.length > remaining) break;
    selected.push({ t: h.t, line });
    remaining -= line.length + 1;
  }
  const earlier = selected.sort((a, b) => a.t - b.t).map(h => h.line);
  const prefix = earlier.length ? `## 直近12手より前の自分の操作（抜粋）\n${earlier.join("\n")}\n\n` : "";
  return `${prefix}## これまでの操作（古い順）\n${lines.join("\n")}\n\n`;
}

export interface ObservationInput {
  /** 世界の日付（仮想時計が始まる日。YYYY-MM-DD）。 */
  date: string;
  now: number;
  /** 同じ部屋で、席にいない人の名前。 */
  emptySeats?: string[];
  history: HistoryEntry[];
  newMailCount: number;
  /** 新しく届いたメールの通知（差出人・件名だけ。メールソフトの通知と同じ程度）。 */
  newMail?: { id: string; from: string; subject: string }[];
  /** aside は、ほかの人に向けた声が耳に入った時刻。 */
  heard: { from: string; to?: string; text: string; aside?: number }[];
  lastResult: string | null;
  browser: { url: string; title: string; snapshot: string | null } | null;
  /** 待っている間に、開いていた画面が変わった。 */
  screenChanged?: boolean;
  /** 自分のメモ（Actor が note で書いたものだけ）。 */
  notes?: string[];
  /** 読んだメール・ファイルの、読んだときの最新の中身（この Actor が実際に読んだものだけ）。 */
  readMemory?: ReadMemoryEntry[];
}

/** 「読んだもの」の節。中身は Actor に返った文字列そのまま（足したり直したりしない）。 */
export function renderReadMemory(entries: ReadMemoryEntry[], date: string): string {
  const blocks = entries.map((e) => {
    const head = e.kind === "mail" ? `### メール ${mailRef(e.key)} ${e.label}` : `### ファイル ${e.label}`;
    return `${head}（${formatDateClock(date, e.t)} に読んだ${e.truncated ? "・途中まで" : ""}）\n${e.content}`;
  });
  return `## 読んだもの（読んだときの中身。ここで見返せる）\n${blocks.join("\n\n")}`;
}

/** メールの番号は、操作に書く形のまま見せる。角かっこで囲むと、4m で始まる番号が文字の飾り（ESC[4m）の残りに見えて、外されてしまう。 */
export const mailRef = (id: string) => `id "${id}"`;

export function buildPrompt(o: ObservationInput, retryNote?: string): { prompt: string; observation: string } {
  const obs: string[] = [];
  obs.push(`## いまの時刻\n${formatLongDate(o.date, o.now)}${formatClock(o.now).slice(0, 5)}`);
  if (o.emptySeats?.length) obs.push(`## 部屋の様子\n${o.emptySeats.map((n) => `- ${n}の席には誰もいません。`).join("\n")}`);
  if (o.notes?.length) obs.push(`## 自分のメモ（自分で書いたもの）\n${o.notes.map((n) => `- ${n}`).join("\n")}`);
  if (o.readMemory?.length) obs.push(renderReadMemory(o.readMemory, o.date));
  const news: string[] = [];
  if (o.newMailCount > 0) {
    news.push(`新しいメールが ${o.newMailCount} 通届いています。`);
    for (const m of o.newMail ?? []) news.push(`  新着: ${mailRef(m.id)} 差出人 ${m.from} / 件名「${m.subject}」`);
  }
  for (const h of o.heard) news.push(h.aside === undefined ? `${h.from}が${h.to ? `${h.to}に` : ""}話しかけてきました: 「${h.text}」` : `${formatClock(h.aside).slice(0, 5)} に、${h.from}が${h.to}に話しているのが聞こえました: 「${h.text}」`);
  if (o.screenChanged) news.push("開いているブラウザーの画面が変わりました。");
  if (news.length) obs.push(`## 新しいできごと\n${news.map((n) => (n.startsWith("  ") ? n : `- ${n}`)).join("\n")}`);
  if (o.lastResult !== null) obs.push(`## 直前の操作の結果\n${o.lastResult}`);
  if (o.browser) {
    obs.push(
      o.browser.snapshot !== null
        ? `## ブラウザーの画面\nURL: ${o.browser.url}\nタイトル: ${o.browser.title}\n${o.browser.snapshot}`
        : `## ブラウザー\n「${o.browser.title}」(${o.browser.url}) を開いたままです。画面を見直すときは look。`,
    );
  }
  const observation = obs.join("\n\n");
  const hist = renderHistory(o);
  const tail = retryNote ? `\n\n（前の返事は使えませんでした: ${retryNote}。JSON オブジェクト 1 つだけで答えてください）` : "";
  return { prompt: `${hist}${observation}\n\n次の 1 手を JSON で答えてください。${tail}`, observation };
}
