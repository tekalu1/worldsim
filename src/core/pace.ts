// 人の時間。手と中身の量から、かかる時間を「読む・打つ・考える・操作する・話す」の内訳つきで出す。
// 値は公表された測定から取り、出どころと幅を一緒に持つ。World の pace（全員）と actors[].pace（その人だけ）で上書きできる。
import { createHash } from "node:crypto";
import { isBrowserAction, type Action } from "./actions.ts";

export type Level = "low" | "mid" | "high";
type ByLevel = Record<Level, number>;

interface PaceEntry {
  unit: string;
  /** 慣れで変わると測られているものだけ、3 つの値を持つ。 */
  value: number | ByLevel;
  /** 元の測定での幅（個人差・条件の差）。 */
  range: [number, number];
  /** 測った条件がここでの使い方と離れている。 */
  weak?: true;
  source: string;
}

const KLM = "https://web.eecs.umich.edu/~kieras/docs/GOMS/KLM.pdf";

export const PACE = {
  ja_copy: { unit: "字/分", value: { low: 20, mid: 50, high: 70 }, range: [20, 70], source: "https://www.goukaku.ne.jp/test_wordpro.html" },
  ja_compose: {
    unit: "字/分",
    value: { low: 16.18, mid: 40.44, high: 56.62 },
    range: [16.18, 56.62],
    weak: true,
    source: "https://cin.ufpe.br/~mlearning/intranet/m-learning/Japanese%20college%20students%27%20typing%20speed%20on%20mobile%20devices.pdf",
  },
  en_copy: { unit: "字/分", value: 257.8, range: [156.8, 358.8], source: "https://userinterfaces.aalto.fi/136Mkeystrokes/resources/chi-18-analysis.pdf" },
  en_compose: { unit: "字/分", value: 122.8, range: [75.55, 170.05], weak: true, source: "https://vvise.iat.sfu.ca/user/data/papers/hexacotext.pdf" },
  ja_read: { unit: "字/分", value: 653, range: [300, 1200], source: "https://www.jstage.jst.go.jp/article/itej/72/10/72_J154/_article/-char/ja/" },
  en_read: { unit: "語/分", value: 238, range: [175, 300], source: "https://gwern.net/doc/psychology/linguistics/2019-brysbaert.pdf" },
  /** 一覧から目当てを探す、流し読み。 */
  ja_skim: { unit: "字/分", value: 1338.4, range: [559.2, 2117.6], weak: true, source: "https://www.jcss.gr.jp/contribution/technicalreport/TR74.pdf" },
  en_skim: { unit: "語/分", value: 450, range: [450, 450], weak: true, source: "https://gwern.net/doc/psychology/linguistics/2019-brysbaert.pdf" },
  /** 画面の短い部品 1 つに目を通す。 */
  scan_item: { unit: "秒/個", value: 0.1, range: [0.1, 0.1], weak: true, source: "https://chi1997.acm.org/proceedings/paper/ajh.html" },
  /** 画面 1 枚を見る時間の伸び方。長い画面を全部は読まない。 */
  page_base: { unit: "秒", value: 25, range: [25, 25], weak: true, source: "https://www.nngroup.com/articles/how-little-do-users-read/" },
  page_per_100_words: { unit: "秒/100 語", value: 4.4, range: [4.4, 4.4], weak: true, source: "https://www.nngroup.com/articles/how-little-do-users-read/" },
  key: { unit: "秒/打鍵", value: { low: 1.2, mid: 0.28, high: 0.12 }, range: [0.12, 1.2], source: KLM },
  point: { unit: "秒/回", value: 1.1, range: [0.8, 1.5], source: KLM },
  click: { unit: "秒/回", value: 0.2, range: [0.2, 0.2], source: KLM },
  home: { unit: "秒/回", value: 0.4, range: [0.4, 0.4], source: KLM },
  prepare: { unit: "秒/手", value: 1.2, range: [0.6, 1.35], source: KLM },
  window: { unit: "秒/回", value: 0.9, range: [0.9, 0.9], source: "https://ir.canterbury.ac.nz/server/api/core/bitstreams/d7e7c73c-d50d-4005-ae38-5ac18a824264/content" },
  ja_speak: { unit: "拍/秒", value: 8, range: [8, 8], source: "https://www.jstage.jst.go.jp/article/jasj/81/1/81_73/_article/-char/ja/" },
  en_speak: { unit: "語/分", value: 196, range: [111, 291], source: "http://itre.cis.upenn.edu/myl/llog/icslp06_final.pdf" },
} satisfies Record<string, PaceEntry>;

export type PaceKey = keyof typeof PACE;
export const PACE_KEYS = Object.keys(PACE) as [PaceKey, ...PaceKey[]];
/** 上書き。数 1 つか、慣れごとの 3 つ。 */
export type PaceOverride = Partial<Record<PaceKey, number | ByLevel>>;

/** 1 手にかかった人の時間（ミリ秒）と、その元になった量。 */
export interface Pace {
  read: number;
  type: number;
  think: number;
  operate: number;
  /** 話す・聞く。 */
  speak: number;
  /** 新しく目を通した字と、もう見た所を開き直した字（時間には入れない）。 */
  read_chars: number;
  reread_chars: number;
  /** 画面で目を通した短い部品の数。 */
  scanned: number;
  /** 打った字。copied_chars は、そのうち目の前の文を写した分。 */
  typed_chars: number;
  copied_chars: number;
  /** 打たずに貼り付けた字。 */
  pasted_chars: number;
  /** 別の道具への切り替え。 */
  switches: number;
}

export const noPace = (): Pace => ({ read: 0, type: 0, think: 0, operate: 0, speak: 0, read_chars: 0, reread_chars: 0, scanned: 0, typed_chars: 0, copied_chars: 0, pasted_chars: 0, switches: 0 });

export function addPace(a: Pace, b: Pace): Pace {
  const out = { ...a };
  for (const k of Object.keys(out) as (keyof Pace)[]) out[k] += b[k];
  return out;
}

export const paceMs = (p: Pace): number => p.read + p.type + p.think + p.operate + p.speak;

export const roundPace = (p: Pace): Pace => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, Math.round(v)])) as unknown as Pace;

// ---- 文字の数え方 ----

/** 日本語として読み書きする字（漢字・かな・全角の記号）。残りは、空白で区切った語として数える。 */
const JA = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/g;
const jaChars = (s: string) => s.match(JA)?.length ?? 0;
const words = (s: string) => s.replace(JA, " ").match(/[\p{L}\p{N}]+(?:[.'’:/-][\p{L}\p{N}]+)*/gu)?.length ?? 0;

/** 声にしたときの拍。かなは 1 拍、漢字は 2 拍とみなす。 */
function beats(s: string): number {
  const kana = s.match(/[\u3041-\u3096\u30a1-\u30fc]/g)?.filter((c) => !/[ぁぃぅぇぉゃゅょァィゥェォャュョ]/.test(c)).length ?? 0;
  return kana + 2 * (s.match(/[\u3400-\u9fff々]/g)?.length ?? 0);
}

/** 同じ行か。引用の印・部品の番号・空白の違いは見ない。 */
const lineKey = (s: string) => createHash("sha1").update(s.replace(/^[>\s]+/, "").replace(/\s+/g, " ").trim()).digest("base64").slice(0, 9);

/** 画面の一覧の 1 行から、人の目に入る文字だけを出す。まとめて読み上げる名前は、中の部品と重なるので数えない。 */
export function screenTexts(snapshot: string): string[] {
  return snapshot.split("\n").flatMap((raw) => {
    const m = /^\s*- ([a-z]+)(?: "((?:[^"\\]|\\.)*)")?((?: ?\[[^\]]*\])*)(:?)\s*(.*)$/.exec(raw);
    if (!m) return /^\s*- \//.test(raw) ? [] : [raw.trim()]; // リンク先（- /url: …）は目に入らない
    const [, role, name = "", , colon, rest] = m;
    const container = colon && !rest && ["row", "treeitem"].includes(role);
    return [container ? "" : name, rest.replace(/^"(.*)"$/, "$1")];
  }).map((s) => s.trim()).filter(Boolean);
}

/** 入力欄に今入っている文字。 */
function fieldValue(snapshot: string, ref: string): string {
  const line = snapshot.split("\n").find((l) => l.includes(`[ref=${ref}]`)) ?? "";
  return line.slice(line.indexOf(`[ref=${ref}]`)).replace(/^(\[[^\]]*\]\s*)+:?\s*/, "").replace(/^"(.*)"$/, "$1");
}

/** 前の文から変えた所だけ。両端の同じ所は打ち直さない。 */
function changedPart(before: string, after: string): string {
  let head = 0;
  while (head < before.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
  return after.slice(head, after.length - tail);
}

/** 前からあった行・引用した行を除いた、新しく打つ行。 */
export function newLines(before: string, after: string): string {
  const had = new Set(before.split("\n").map((l) => l.trim()));
  return after.split("\n").filter((l) => l.trim() && !had.has(l.trim())).join("\n");
}

const COPY_RUN = 8;

/** 目の前にある文（source）を写した所と、自分で書いた所に分ける。写し = 区切りまで丸ごとあるか、8 字以上続けて同じ。写しは、ひと続きごとに分ける。 */
export function splitCopied(text: string, source: string): { copied: string[]; composed: string } {
  const copied: string[] = [];
  let composed = "";
  let copying = false;
  const copy = (s: string) => {
    if (copying) copied[copied.length - 1] += s;
    else copied.push(s);
    copying = true;
  };
  for (const part of text.split(/(\s+|[、。,:：「」『』（）()]+)/)) {
    if (!part.trim()) {
      // 行頭の字下げは打つ量に入れない
      const gap = part.slice(0, 1);
      if (copying) copied[copied.length - 1] += gap;
      else composed += gap;
      continue;
    }
    if (copying ? source.includes(copied.at(-1)! + part) : part.length > 1 && source.includes(part)) {
      copy(part);
      continue;
    }
    for (let i = 0; i < part.length; ) {
      let n = 0;
      if (source.includes(part.slice(i, i + COPY_RUN)) && i + COPY_RUN <= part.length) {
        n = COPY_RUN;
        while (i + n < part.length && source.includes(part.slice(i, i + n + 1))) n++;
      }
      if (n) copy(part.slice(i, i + n));
      else {
        composed += part[i];
        copying = false;
      }
      i += n || 1;
    }
  }
  return { copied, composed };
}

// ---- 1 手の時間 ----

type Tool = "browser" | "files" | "mail";
/** 目の前に出す道具。別の道具に替えるときに、窓を切り替える。 */
export type Surface = Tool | "desktop" | "app";

export function surfaceOf(a: Action): Surface | null {
  if (isBrowserAction(a)) return "browser";
  if (a.type.startsWith("gui_")) return "desktop";
  if (["inbox", "read_mail", "send_mail"].includes(a.type)) return "mail";
  if (["ls", "read_file", "write_file", "copy_file", "move_file", "note"].includes(a.type)) return "files";
  return a.type === "app" ? "app" : null;
}

const toolOf = (s: Surface | null): Tool => (s === "browser" || s === "app" ? "browser" : s === "mail" ? "mail" : "files");

/** 手を打つときに、その人の目の前にあるもの。 */
export interface Desk {
  /** 目の前にある文（写したかどうかを見る）。 */
  source: string;
  /** 今のブラウザーの画面。 */
  screen: string;
  /** 書く先のファイルの、今の中身。 */
  existing?: string;
  /** 直前まで使っていた道具。 */
  surface?: Surface;
}

export class Pacer {
  constructor(
    private skill: Record<Tool, Level>,
    private overrides: (PaceOverride | undefined)[] = [],
  ) {}

  /** 新しく目に入ったものを読む時間。seen には、その人がもう見た行を足していく。 */
  read(text: string, how: "text" | "list" | "screen", seen: Set<string>): Pace {
    const p = noPace();
    const fresh: string[] = [];
    for (const line of how === "screen" ? screenTexts(text) : text.split("\n").map((l) => l.trim())) {
      if (!line) continue;
      const key = lineKey(line);
      if (seen.has(key)) p.reread_chars += line.length;
      else {
        seen.add(key);
        fresh.push(line);
        p.read_chars += line.length;
      }
    }
    if (how !== "screen") {
      p.read = this.readMs(fresh.join("\n"), how === "list" ? "skim" : "read");
      return p;
    }
    let ms = 0;
    for (const s of fresh) {
      const full = this.readMs(s);
      if (full <= 2000) {
        p.scanned++;
        ms += Math.min(full, this.rate("scan_item") * 1000);
      } else ms += full;
    }
    const asWords = (this.readMs(fresh.join("\n")) / 60_000) * this.rate("en_read");
    p.read = Math.min(ms, (this.rate("page_base") + (this.rate("page_per_100_words") * asWords) / 100) * 1000);
    return p;
  }

  /** 声を出す・聞く時間。 */
  speak(text: string): Pace {
    return { ...noPace(), speak: (beats(text) / this.rate("ja_speak")) * 1000 + (words(text) / this.rate("en_speak")) * 60_000 };
  }

  /** 決めてから、手を終えるまでの時間（結果を読む時間は入れない）。 */
  act(a: Action, desk: Desk): Pace {
    const surface = surfaceOf(a);
    const tool = toolOf(surface);
    const s = (k: PaceKey, n = 1) => this.rate(k, tool) * n * 1000;
    const press = s("point") + s("click");
    const hands = s("home", 2);
    const p = noPace();
    p.think = s("prepare");
    // 元の文を選んで写し、書く先を押して貼る
    const pasteMs = 2 * press + s("point") + s("key", 4) + s("window");
    const type = (text: string, paste = false) => {
      const { copied, composed } = splitCopied(text, desk.source);
      p.typed_chars += composed.length;
      p.type += this.typeMs(composed, "compose", tool);
      for (const run of copied) {
        const ms = this.typeMs(run, "copy", tool);
        if (paste && pasteMs < ms) {
          p.pasted_chars += run.length;
          p.operate += pasteMs;
          continue;
        }
        p.typed_chars += run.length;
        p.copied_chars += run.length;
        p.type += ms;
      }
    };
    const name = (path: string) => path.split("/").pop() ?? path;

    if ("ref" in a && surface === "browser" && !desk.screen.includes(`[ref=${a.ref}]`)) return p; // 今の画面に無い番号。人なら手を出す前に気づく
    if (surface && desk.surface && surface !== desk.surface) {
      p.switches = 1;
      p.operate += s("window");
    }
    switch (a.type) {
      case "goto":
        p.operate += press;
        // 目の前にある URL は、押して開く
        if (!desk.source.includes(a.url)) {
          p.operate += hands + s("key");
          type(a.url);
        }
        break;
      case "click": case "gui_click": case "ls": case "inbox": p.operate += press; break;
      case "read_file": case "read_mail": case "gui_open": p.operate += press + s("click"); break;
      case "fill":
        p.operate += press + hands;
        type(changedPart(fieldValue(desk.screen, a.ref), a.text), a.paste);
        break;
      case "select": p.operate += press * (1 + [a.option].flat().length); break;
      // 置き場を開く・1 つずつ選ぶ・決める
      case "pick_files": p.operate += press * (2 + [a.paths].flat().length); break;
      case "cancel_pick": p.operate += press; break;
      case "press": case "gui_key": p.operate += s("key", a.key.split("+").length); break;
      case "gui_type": p.operate += hands; type(a.text, a.paste); break;
      case "gui_save": p.operate += s("key", 2); break;
      case "write_file":
        // 開く（新しく作る）・書く・保存する
        p.operate += press + s("click") + hands + s("key", 2);
        if (desk.existing === undefined) type(name(a.path));
        type(newLines(desk.existing ?? "", a.content), a.paste);
        break;
      case "copy_file": case "move_file":
        // 選ぶ・切り取るか写す・置く先を開く・貼る
        p.operate += 2 * press + s("key", 4);
        if (name(a.src) !== name(a.dst) && !a.dst.endsWith("/")) type(name(a.dst));
        break;
      case "send_mail": {
        const reply = /^(re|fwd?)\s*[:：]\s*/i.exec(a.subject);
        if (!reply || !desk.source.includes(a.subject.slice(reply[0].length))) type(a.subject);
        p.operate += press * (2 + [a.to].flat().length) + hands;
        type(a.body.split("\n").filter((l) => !/^\s*[>＞]/.test(l)).join("\n"), a.paste);
        break;
      }
      case "note": p.operate += press + hands; type(a.text); break;
      case "say": return addPace(p, this.speak(a.text));
      case "app":
        if (a.seconds !== undefined) {
          p.operate += a.seconds * 1000;
          break;
        }
        p.operate += press;
        for (const v of Object.values(a.args)) {
          p.operate += press;
          if (typeof v === "boolean") continue;
          p.operate += hands;
          type(String(v));
        }
        break;
      case "look": case "gui_look": case "gui_windows": case "gui_shot": case "wait": case "finish": break;
    }
    return p;
  }

  /** その人の、その道具での値。上書き（先に書いたものが勝つ）・表の順に見る。 */
  rate(key: PaceKey, tool: Tool = "browser"): number {
    const v = this.overrides.find((o) => o?.[key] !== undefined)?.[key] ?? PACE[key].value;
    return typeof v === "number" ? v : v[this.skill[tool]];
  }

  private readMs(text: string, how: "read" | "skim" = "read"): number {
    return (jaChars(text) / this.rate(`ja_${how}`) + words(text) / this.rate(`en_${how}`)) * 60_000;
  }

  private typeMs(text: string, how: "copy" | "compose", tool: Tool): number {
    const ja = jaChars(text);
    return (ja / this.rate(`ja_${how}`, tool) + (text.length - ja) / this.rate(`en_${how}`, tool)) * 60_000;
  }
}
