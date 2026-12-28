// 決まりの文書（Markdown・ただの文章）を、文の一覧に分ける。見るのは見出し・番号・箇条書き・段落という文書の作りだけで、題材の言葉は使わない。
// 切れ目を入れるだけで、何も捨てない: 全部の文の source をつなぐと、元の文書と 1 字も違わない。
import type { Rule } from "./doubts.ts";

export interface RuleText extends Rule {
  /** 元の文書の名前。 */
  path: string;
  /** 文が始まる行（1 から）。 */
  line: number;
  /** 元の文書の、この文が受け持つ部分（見出し・空行・飾りの行も含む）。 */
  source: string;
}

/** これより長い文は、項目・段落・文の順に、収まる所まで分ける。測ったときの 1 文は、ほとんどがこれより短い。 */
const LONG = 800;
/** 文字と数字がこれより少ない切れ端（区切り線・「以上」など）は、隣に付ける。 */
const SCRAP = 4;
/** 文がこれより少ない文書は、いちばん外側の項目まで分ける（項目の中の但し書きや例外は離さない）。大きなかたまりのままだと、迷う所を 1 つずつしか指せない。 */
const FEW = 10;
const TITLE = 60;

interface Line {
  start: number;
  end: number;
  /** 行末の空白を除いた中身。 */
  text: string;
  indent: number;
  blank: boolean;
  /** コードの囲みの中。印を読まない。 */
  fenced: boolean;
}
interface Mark {
  /** 印の種類。同じ種類なら並び、rank が大きいほど内側。 */
  family: string;
  rank: number;
  /** 印より後ろの文字。 */
  rest: string;
  /** 条や 3.2 のように、番号だけで 1 つの決まりを指すもの。 */
  article?: boolean;
  /** 番号の値。次の番号かを見る。 */
  value?: number;
}
interface Span {
  start: number;
  end: number;
}
interface Section extends Span {
  /** 見出しの行が終わる所。 */
  body: number;
  crumbs: string[];
  /** 番号だけで 1 つの決まりを指す見出し。中の段落は、合わせて 1 つの決まりと読む。 */
  article: boolean;
}

const N = "[0-9０-９一二三四五六七八九十百〇]+";
const DIVISIONS = "編部章節款目条";
const DIVISION = new RegExp(`^第${N}([${DIVISIONS}])(?:の${N})*(?=[\\s（(【［「:：]|$)`);
const WORD_DIVISION = /^(part|chapter|article|section)\s+(?:\d+(?:\.\d+)*|[ivxlc]+|[a-z])(?![\p{L}\p{N}])[.:]?/iu;
const WORD_RANK = ["part", "chapter", "article", "section"];
const DECIMAL = /^§*\s*([0-9０-９]{1,3}(?:[.．\-－][0-9０-９]{1,3})+)[.．)）]?(?=[\s（(【「])/;
const NUMBER = /^(?:§+\s*[0-9０-９]+|[0-9０-９]{1,3}[.．、])(?![0-9０-９])/;
const BARE_NUMBER = /^[0-9０-９]{1,3}(?=[\s　])/;
const ITEMS: [string, RegExp][] = [
  ["paren", /^[（(](?:[0-9０-９]{1,3}|[一二三四五六七八九十]{1,3}|[a-zA-Z]{1,4}|[ア-ン])[)）]/],
  ["close", /^[0-9０-９]{1,3}[)）]/],
  ["circle", /^[①-⑳]/],
  ["kanji", /^[一二三四五六七八九十]{1,3}[、.．\s　]/],
  ["kana", /^[ア-ン][、.．)）\s　]/],
  ["letter", /^[a-zA-Z][.)]\s/],
  ["bullet", /^(?:[-*+]\s|[・•‣])/],
];
const SIGN = /^([●○◆◇■□▪▲△])\s*/;
const BRACKET = /^(?:【[^【】]+】|\*\*[^*]+\*\*[:：]?|__[^_]+__[:：]?)$/;
const CAPTION = /^[（(][^（）()]+[)）]$/;
const SENTENCE_END = /[。．.！!？?：:；;、,]$/;

const letters = (s: string) => s.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
const isTitle = (s: string) => letters(s) > 0 && s.length <= TITLE && !SENTENCE_END.test(s);

function linesOf(text: string): Line[] {
  const out: Line[] = [];
  let fence = "";
  for (const m of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const raw = m[0].replace(/^\uFEFF/, "").trimEnd();
    const content = raw.trimStart();
    const mark = /^(?:```+|~~~+)/.exec(content)?.[0];
    const fenced = Boolean(fence || mark);
    if (fence ? mark?.startsWith(fence) && content === mark : mark) fence = fence ? "" : mark!;
    // 行の頭の全角の空白 1 つは、段落の始まりの字下げ
    const indent = /^　\S/.test(raw) ? 0 : raw.length - content.length;
    out.push({ start: m.index, end: m.index + m[0].length, text: content, indent, blank: !content, fenced });
  }
  return out;
}

/** 番号・記号の印。前の行の続きで数字から始まる行を、番号と読まない。 */
function markOf(line: Line, before: Line | undefined): Mark | undefined {
  if (line.fenced || line.blank) return undefined;
  const s = line.text;
  const cut = (m: RegExpExecArray) => s.slice(m[0].length).trim();
  let m = DIVISION.exec(s);
  if (m) return { family: "division", rank: DIVISIONS.indexOf(m[1]), rest: cut(m), article: m[1] === "条" };
  if ((m = WORD_DIVISION.exec(s)) && /^[A-Z]/.test(s) && (/[.:]$/.test(m[0]) || !cut(m) || isTitle(cut(m)))) {
    const rank = WORD_RANK.indexOf(m[1].toLowerCase());
    return { family: "division", rank, rest: cut(m), article: rank > 1 };
  }
  const number = (m: RegExpExecArray, rank = 1) => ({ family: "number", rank, rest: cut(m), article: rank > 1, value: Number(m[0].normalize("NFKC").match(/\d+/g)!.at(-1)) });
  if ((m = DECIMAL.exec(s))) return number(m, m[1].split(/[.．\-－]/).length);
  if ((m = NUMBER.exec(s))) return number(m);
  const fresh = !before || before.blank || SENTENCE_END.test(before.text) || /^#/.test(before.text);
  if (fresh && (m = BARE_NUMBER.exec(s))) return number(m);
  for (const [family, re] of ITEMS) if ((m = re.exec(s))) return { family, rank: 1, rest: cut(m) };
  if ((m = SIGN.exec(s))) return { family: m[1], rank: 1, rest: cut(m) };
  return undefined;
}

const sameKind = (a: Mark | undefined, b: Mark | undefined) => a !== undefined && a.family === b?.family && a.rank === b.rank;

/** 見出しで区切る。返す範囲は、文書を隙間なく覆う。 */
function sectionsOf(text: string, lines: Line[]): Section[] {
  const marks = lines.map((l, i) => markOf(l, lines[i - 1]));
  const near = (i: number, step: 1 | -1) => {
    let k = i + step;
    while (lines[k]?.blank) k += step;
    return k;
  };
  const out: Section[] = [{ start: 0, end: text.length, body: 0, crumbs: [], article: false }];
  const open: { family: string; rank: number; value?: number; indent: number; title: string }[] = [];
  const begin = (first: number, bodyAt: number, mark: Pick<Mark, "family" | "rank" | "value" | "article">, title: string) => {
    const same = open.findIndex((h) => h.family === mark.family && h.rank >= mark.rank);
    const outer = open.findLastIndex((h) => h.family === mark.family && h.rank < mark.rank);
    if (same >= 0) open.length = same;
    else if (outer >= 0) open.length = outer + 1;
    open.push({ family: mark.family, rank: mark.rank, value: mark.value, indent: lines[first].indent, title });
    out[out.length - 1].end = lines[first].start;
    out.push({ start: lines[first].start, end: text.length, body: bodyAt, crumbs: open.map((h) => h.title), article: mark.article === true });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.blank || line.fenced) continue;
    const sharp = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line.text);
    const under = line.text.length > 2 && !marks[i] ? /^(=+|-+)$/.exec(lines[i + 1]?.text ?? "") : null;
    if (sharp || (under && under[0].length > 2 && isTitle(line.text) && (i === 0 || lines[i - 1].blank) && !line.text.startsWith("|"))) {
      const title = sharp ? sharp[2] : line.text;
      const last = sharp ? i : i + 1;
      begin(i, lines[last].end, { family: "#", rank: sharp ? sharp[1].length : under![0][0] === "=" ? 1 : 2, article: markOf({ ...line, text: title }, undefined)?.article }, title);
      i = last;
      continue;
    }
    const next = near(i, 1);
    if (BRACKET.test(line.text) && next < lines.length) {
      begin(i, line.end, { family: line.text[0], rank: 1 }, line.text.replace(/^(\*\*|__)(.*)\1([:：]?)$/, "$2$3"));
      continue;
    }
    // 条の前の行に、かっこだけの題を置く書き方
    if (CAPTION.test(line.text) && !marks[i] && marks[next]?.article) continue;
    const mark = marks[i];
    if (!mark) continue;
    const follows = next < lines.length && !sameKind(mark, marks[next]);
    if (mark.family === "division") {
      const caption = near(i, -1);
      const first = caption >= 0 && mark.article && !marks[caption] && CAPTION.test(lines[caption].text) ? caption : i;
      // 番号の後に本文が続く行は、番号と、すぐ後ろのかっこの題までを見出しにする
      const whole = !mark.rest || (isTitle(mark.rest) && (follows || !mark.article));
      const head = line.text.length - mark.rest.length;
      const named = whole ? line.text.length : head + (/^[（(【［「][^）)】］」]*[）)】］」]/.exec(mark.rest)?.[0].length ?? 0);
      const title = [first < i ? lines[first].text : "", line.text.slice(0, named).trim()].filter(Boolean).join(" ");
      begin(first, whole ? line.end : line.start + (text.slice(line.start, line.end).indexOf(line.text) + named), mark, title);
      continue;
    }
    if (mark.family !== "number" && !SIGN.test(line.text)) continue;
    // 番号の題の次に来る番号は、題が無くても並べる
    const inSeries = open.some((h) => h.family === "number" && h.family === mark.family && h.rank === mark.rank && h.value! + 1 === mark.value && line.indent <= h.indent);
    // 並んだ項目の 1 つではなく、題だけの行で、下に中身が続くもの
    if (isTitle(mark.rest) && follows && (inSeries || !sameKind(mark, marks[near(i, -1)]))) begin(i, line.end, mark, line.text);
    else if (inSeries) begin(i, line.start, mark, "");
  }
  return out;
}

/** starts（行の番号）で切る。1 つにしかならなければ undefined。 */
function cutAt(span: Span, lines: Line[], starts: number[]): Span[] | undefined {
  const at = [...new Set([span.start, ...starts.map((i) => lines[i].start)])];
  if (at.length < 2) return undefined;
  return at.map((start, k) => ({ start, end: at[k + 1] ?? span.end }));
}

const inside = (span: Span, lines: Line[]) => lines.map((_, i) => i).filter((i) => lines[i].end > span.start && lines[i].start < span.end);

/** 並んだ項目ごと。いちばん外側の並びだけを見る。始めの行の印に並ぶ相手が無ければ、その中の並びを見る（leading なら見ない）。 */
function items(span: Span, lines: Line[], leading = false): Span[] | undefined {
  const own = inside(span, lines);
  const head = own.find((i) => !lines[i].blank);
  const kind = (i: number) => markOf(lines[i], lines[i - 1]);
  const first = own.find((i) => kind(i) && (i !== head || own.some((k) => k > i && sameKind(kind(i), kind(k)) && lines[k].indent <= lines[i].indent)));
  if (first === undefined || (leading && first !== head)) return undefined;
  return cutAt(span, lines, own.filter((i) => i >= first && i !== head && sameKind(kind(i), kind(first)) && lines[i].indent <= lines[first].indent));
}

/** 表の行ごと。題の行は、最初の行に付ける。 */
function rows(span: Span, lines: Line[]): Span[] | undefined {
  const row = (i: number) => !lines[i]?.fenced && lines[i]?.text.startsWith("|");
  return cutAt(span, lines, inside(span, lines).filter((i) => row(i) && row(i - 1) && !/^[|\s:-]+$/.test(lines[i].text) && !/^[|\s:-]+$/.test(lines[i - 1].text)));
}

const startsWithItem = (span: Span, lines: Line[]) => {
  const head = inside(span, lines).find((i) => !lines[i].blank);
  return head !== undefined && markOf(lines[head], lines[head - 1]) !== undefined;
};

/** 段落ごと。段落の後の箇条書きは、その段落に付ける。箇条書きから始まるなら、項目ごと。 */
function blocks(span: Span, lines: Line[]): Span[] | undefined {
  const own = inside(span, lines);
  const head = own.find((i) => !lines[i].blank);
  if (head === undefined) return undefined;
  const isItem = (i: number) => markOf(lines[i], lines[i - 1]) !== undefined;
  const starts = own.filter((i) => i > head && !lines[i].blank && lines[i - 1].blank && !(lines[i].fenced && lines[i - 1].fenced) && lines[i].indent <= lines[head].indent && !isItem(i));
  const parts = cutAt(span, lines, starts) ?? [span];
  const out = parts.flatMap((p) => (startsWithItem(p, lines) && items(p, lines, true)) || [p]);
  return out.length > 1 ? out : undefined;
}

/** 文の終わりごと。かっこの中では切らず、room に収まる間はまとめる。 */
function sentences(span: Span, text: string, room: number): Span[] | undefined {
  const s = text.slice(span.start, span.end);
  const ends: number[] = [];
  let depth = 0;
  for (const m of s.matchAll(/[（(「『]|[）)」』]|\n\s*\n|[。！？]|[.!?]["')\]]*\s+(?=[A-Z0-9"(])/g)) {
    if (/^[（(「『]/.test(m[0])) depth++;
    else if (/[）)」』]/.test(m[0])) depth = Math.max(0, depth - 1);
    else if (m[0][0] === "\n") depth = 0;
    if (/^[。！？.!?]/.test(m[0]) && !depth) ends.push(m.index + m[0].length);
  }
  const at = [0];
  ends.push(s.length);
  for (let k = 0; k < ends.length - 1; k++) if (ends[k + 1] - at[at.length - 1] > room) at.push(ends[k]);
  if (at.length < 2) return undefined;
  return at.map((a, k) => ({ start: span.start + a, end: span.start + (at[k + 1] ?? s.length) }));
}

export function splitRules(docs: { path: string; content: string }[]): RuleText[] {
  const out: RuleText[] = [];
  for (const { path, content } of docs) {
    const lines = linesOf(content);
    const size = (p: Span) => content.slice(p.start, p.end).trim().length;
    const shrink = (p: Span): Span[] => {
      if (size(p) <= LONG) return [p];
      const smaller = blocks(p, lines) ?? items(p, lines) ?? rows(p, lines);
      return smaller ? smaller.flatMap(shrink) : (sentences(p, content, LONG) ?? [p]);
    };
    const joinScraps = (parts: Span[]) => {
      const kept: Span[] = [];
      let lead: Span | undefined;
      for (const p of parts) {
        const prev = kept[kept.length - 1];
        if (letters(content.slice(p.start, p.end)) >= SCRAP) kept.push({ start: lead?.start ?? p.start, end: p.end }), (lead = undefined);
        else if (prev) prev.end = p.end;
        else lead = { start: lead?.start ?? p.start, end: p.end };
      }
      return lead ? [...kept, lead] : kept;
    };

    const sections = sectionsOf(content, lines);
    let units = sections.map((section) => {
      const body = { start: section.body, end: section.end };
      return { section, parts: joinScraps((section.article ? [body] : (blocks(body, lines) ?? [body])).flatMap(shrink)) };
    });
    const total = () => units.reduce((n, u) => n + u.parts.filter((p) => size(p) > 0).length, 0);
    while (total() < FEW) {
      const before = total();
      units = units.map((u) => ({ ...u, parts: joinScraps(u.parts.flatMap((p) => blocks(p, lines) ?? (startsWithItem(p, lines) ? undefined : items(p, lines)) ?? [p])) }));
      if (total() <= before) break;
    }
    if (total() === 1) units = units.map((u) => ({ ...u, parts: joinScraps(u.parts.flatMap((p) => sentences(p, content, 0) ?? [p])) }));

    // 中身の無い見出しは、下の見出しの名前に残る。下が無ければ、見出しだけで 1 つの文にする
    let from = 0;
    units.forEach(({ section, parts }, n) => {
      const child = units[n + 1]?.section;
      const empty = parts.every((p) => size(p) === 0);
      const last = n === units.length - 1;
      if (empty && !last && (!section.crumbs.length || child.crumbs.length > section.crumbs.length)) return;
      if (empty && last && !section.crumbs.length) return;
      const crumbs = [docs.length > 1 ? path : "", ...section.crumbs].filter(Boolean).join(" > ");
      for (const p of parts) {
        const text = content.slice(p.start, p.end);
        const at = empty ? section.start : p.start + text.search(/\S/);
        out.push({ id: `r${out.length + 1}`, heading: crumbs, text: text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim(), path, line: content.slice(0, at).split("\n").length, source: content.slice(from, p.end) });
        from = p.end;
      }
    });
  }
  return out;
}
