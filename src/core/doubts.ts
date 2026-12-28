// 決まりの文の一覧から、人が判断に迷いそうな文を上から並べ、迷う理由・割れる場面・聞く相手を付ける。
// 効くのは文のあいまいさより「その文に当たる人の多さ」なので、全部の文を見せて見比べさせ、さらに迷う場面を作らせて数える。
// 点と順位は規則で計算する。点はその決まりの中の順番で、確率ではなく、別の決まりの点とは比べられない。
// 指示文・回数・計算を変えると、測った成績（docs/architecture.md の「決まりの文書から、人が迷う所を探す」）が当てはまらなくなる。
import { askChecked, NoAnswerError } from "./judge-json.ts";
import type { LlmProvider, LlmResult } from "./llm.ts";
import { pool } from "./pool.ts";

export interface Rule {
  id: string;
  heading: string;
  text: string;
}

export interface Doubt {
  /** 迷いを残している言葉（文からそのまま）。 */
  quote: string;
  why: string;
  /** 1 つの場面と、読み方で割れる 2 つの結果。 */
  split: { facts: string; reading_a: string; reading_b: string };
  /** 実は答えが書いてある、ほかの文の id。 */
  settled_by: string[];
  ask_whom: string;
  ask_what: string;
}

export type RankedRule<R extends Rule = Rule> = R & {
  rank: number;
  /** 0〜1。look（見比べ）と scene（場面）の平均。 */
  score: number;
  look: number;
  scene: number;
  /** この文が迷いの元になった場面。 */
  cases: { facts: string; question: string }[];
  /** 上位だけに付く。null は、聞き直しても使える返事が無かったもの。 */
  doubt?: Doubt | null;
};

export interface DoubtReport<R extends Rule = Rule> {
  /** 迷いそうな順。 */
  rules: RankedRule<R>[];
  llm: { raters: string[]; writer: string; calls: number; cost_usd: number };
}

export interface DoubtOptions {
  /** 文を見比べる AI。種類の違うものを並べると、片方の癖が薄まる。 */
  raters: LlmProvider[];
  /** 場面と理由を書く AI。 */
  writer: LlmProvider;
  /** 理由を書く数。 */
  top?: number;
  /** 同時に呼ぶ数。 */
  concurrency?: number;
  log?: (m: string) => void;
}

const SYSTEM = "You study a set of rules as it is used in real working life. Use only the rules shown and common knowledge of how work is done. Reply with JSON only.";

const QUESTIONS = [
  "how many people, and how often, meet a situation in which this provision decides what they must do. 0 = hardly anyone, 10 = nearly everyone who works under these rules, all the time.",
  "how likely it is that people working under these rules stop at this provision and need to ask someone how it applies to their case. Weigh both how many people meet it and how often their real cases do not fit its wording. 0 = nobody would ask, 10 = asked again and again.",
  "how often people bring a thing, method, place or arrangement that the wording of this provision did not foresee, and want to know whether it is covered or acceptable. 0 = never, 10 = again and again.",
];
/** 同じ問いを同じ AI に聞く回数。 */
const REPEATS = 3;

const VIEWS = [
  "people who do the everyday work the rules govern",
  "people who plan, supervise or sign off that work and answer for the result",
  "people who supply products, services or advice to those who must follow the rules",
  "people whose case is slightly unusual: a mixed, borderline, temporary or changing situation",
  "people who want to do it another way than the rules describe and need to know whether that is acceptable",
  "people who disagree with a colleague, client or inspector about what the rules require",
  "small organisations or individuals without specialists, meeting the rules for the first time",
  "people who must fit these rules together with other rules, contracts or existing arrangements",
];
const MAIN_WEIGHT = 3;
const CASES_SHOWN = 6;
/** 1 回の返事で点を付けさせる文の数。2 割までのはみ出しは分けない。 */
const RATED_AT_ONCE = 100;

interface Case {
  facts: string;
  question: string;
  main: string;
  also: string[];
}
type Ask = <T>(llm: LlmProvider, actorId: string, prompt: string, read: (json: any) => T) => Promise<T>;

const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
const squeeze = (s: string) => s.replace(/\s+/g, "");
const intro = (rules: Rule[]) => `<rules>\n${rules.map((r) => `[${r.id}] ${r.heading}\n${r.text}`).join("\n\n")}\n</rules>\n\n`;

/** 全体の中の位置（0〜1）。同点は真ん中に置く。 */
export function rankOf(values: number[]): number[] {
  return values.map((v) => {
    const below = values.filter((x) => x < v).length;
    const same = values.filter((x) => x === v).length;
    return (below + (same - 1) / 2) / Math.max(1, values.length - 1);
  });
}

function batches<T>(items: T[]): T[][] {
  if (items.length <= RATED_AT_ONCE * 1.2) return [items];
  return Array.from({ length: Math.ceil(items.length / RATED_AT_ONCE) }, (_, i) => items.slice(i * RATED_AT_ONCE, (i + 1) * RATED_AT_ONCE));
}

function rate(ask: Ask, llm: LlmProvider, rules: Rule[], batch: Rule[], question: string): Promise<number[]> {
  const shape = [...batch.slice(0, 2).map((r) => `"${r.id}": n`), "..."].join(", ");
  const prompt = `${intro(rules)}Each provision starts with its id in brackets. Rate every provision, comparing them with each other: ${question}
Use the whole scale and spread the ratings.
Reply with one line of JSON holding all ${batch.length} ids: {${shape}}`;
  return ask(llm, "doubts-rate", prompt, (json) =>
    batch.map(({ id }) => {
      if (!Number.isFinite(json[id])) throw new Error(`${id} の点が無い`);
      return json[id];
    }),
  );
}

function imagine(ask: Ask, llm: LlmProvider, rules: Rule[], view: string): Promise<Case[]> {
  const prompt = `${intro(rules)}Each provision starts with its id in brackets.
Think of 15 different, realistic situations met by ${view}. Choose situations by how often they come up in practice, not to cover the rules evenly; several situations may fall under the same provision.
In each, the person has read the rules, still cannot tell what to do, and would write to the authority that issued them. For each give the facts, the question, "main": the one provision whose wording leaves the question open, and "also": other provisions that would have to be cited in the answer (0-3). Write facts and question in the language of the rules.
Reply:{"cases":[{"facts":"<one sentence>","question":"<one sentence>","main":"<id>","also":["<id>"]}]}`;
  return ask(llm, "doubts-scene", prompt, (json) => {
    if (!(json.cases?.length > 5)) throw new Error("場面が足りない");
    return json.cases.map((c: any) => ({ ...c, also: [c.also ?? []].flat() }));
  });
}

function explain(ask: Ask, llm: LlmProvider, rules: Rule[], rule: Rule, near: Case[]): Promise<Doubt> {
  const prompt = `${intro(rules)}People working under these rules are expected to stop at provision [${rule.id}]. Situations that led there:
${near.map((c) => `- ${c.facts} ${c.question}`).join("\n") || "- (none collected)"}

Explain where the doubt lies. Before you call something open, look through all the rules shown for words that settle it.
Work from the rules shown alone. Even if you recognise them, do not state, quote or hint at what other parts, definitions, guidance or rulings say; if a term is not defined in the rules shown, say just that.
"quote" must be copied character for character from provision [${rule.id}], one unbroken passage.
Reply in the language of the rules: {"quote":"<the words that leave the doubt>","why":"<why those words do not settle it, one or two sentences>","split":{"facts":"<one ordinary situation>","reading_a":"<what follows if read one way>","reading_b":"<what follows if read the other way>"},"settled_by":"<id of another provision that settles it, or empty>","ask_whom":"<role of the person in the organisation, or the body that issued the rules, who can decide>","ask_what":"<one question that, once answered, lets the reader decide the situation above>"}`;
  const own = squeeze(rule.heading + rule.text);
  return ask(llm, "doubts-why", prompt, (json) => {
    if (!json.quote || !json.split?.facts || !json.ask_what) throw new Error("理由の欄が足りない");
    if (!own.includes(squeeze(String(json.quote)))) throw new Error(`引用が ${rule.id} に無い`);
    const text = (v: unknown) => String(v ?? "");
    const settled = text(json.settled_by);
    return {
      quote: text(json.quote),
      why: text(json.why),
      split: { facts: text(json.split.facts), reading_a: text(json.split.reading_a), reading_b: text(json.split.reading_b) },
      settled_by: rules.filter((r) => r.id !== rule.id && settled.split(/[\s,、[\]]+/).includes(r.id)).map((r) => r.id),
      ask_whom: text(json.ask_whom),
      ask_what: text(json.ask_what),
    };
  });
}

/** 文ごとの点・順位と、上位の理由。順位に要る返事が揃わないとき、費用の上限に達したときは投げる。 */
export async function findDoubts<R extends Rule>(rules: R[], o: DoubtOptions): Promise<DoubtReport<R>> {
  if (!rules.length) throw new Error("決まりの文が無い");
  if (!o.raters.length) throw new Error("見比べる AI が要る");
  const at = new Map(rules.map((r, i) => [r.id, i]));
  if (at.size !== rules.length || at.has("")) throw new Error("決まりの文の id は、空でなく、重ならないこと");
  const say = o.log ?? (() => {});
  const size = o.concurrency ?? 3;
  const llm = { raters: o.raters.map((r) => r.name), writer: o.writer.name, calls: 0, cost_usd: 0 };
  const count = (r: LlmResult) => {
    llm.calls++;
    llm.cost_usd += r.costUsd;
  };
  const ask: Ask = (provider, actorId, prompt, read) => askChecked(provider, { actorId, system: SYSTEM, prompt }, count, read);

  // 見比べ: 問い × AI ごとに、くり返しの平均点を順位にする
  const lines = o.raters.flatMap((rater) => QUESTIONS.map((question) => ({ rater, question, sums: rules.map(() => 0) })));
  const rating = lines.flatMap((line) =>
    Array.from({ length: REPEATS }, () => batches(rules)).flat().map((batch) => async () => {
      const points = await rate(ask, line.rater, rules, batch, line.question);
      batch.forEach((r, i) => (line.sums[at.get(r.id)!] += points[i]));
    }),
  );
  // 場面: 迷いの元になった文と、答えに引く文を数える
  const byView: Case[][] = VIEWS.map(() => []);
  const imagining = VIEWS.map((view, i) => async () => {
    byView[i] = await imagine(ask, o.writer, rules, view);
  });
  say(`${rules.length} 個の文を見比べ、迷う場面を集めています`);
  await pool([...rating, ...imagining], size, (job) => job());

  const cases = byView.flat().filter((c) => at.has(c.main));
  const ranks = lines.map((l) => rankOf(l.sums.map((s) => s / REPEATS)));
  const look = rankOf(rules.map((_, i) => mean(ranks.map((r) => r[i]))));
  const scene = rankOf(rules.map(({ id }) => cases.reduce((n, c) => n + (c.main === id ? MAIN_WEIGHT : c.also.includes(id) ? 1 : 0), 0)));
  const ranked: RankedRule<R>[] = rules
    .map((r, i) => ({ ...r, rank: 0, score: (look[i] + scene[i]) / 2, look: look[i], scene: scene[i], cases: cases.filter((c) => c.main === r.id).map(({ facts, question }) => ({ facts, question })) }))
    .sort((a, b) => b.score - a.score)
    .map((r, i) => ({ ...r, rank: i + 1 }));

  const top = ranked.slice(0, o.top ?? 10);
  if (top.length) say(`上位 ${top.length} 個の理由を書いています`);
  await pool(top, size, async (rule) => {
    const near = [...cases.filter((c) => c.main === rule.id), ...cases.filter((c) => c.main !== rule.id && c.also.includes(rule.id))];
    try {
      rule.doubt = await explain(ask, o.writer, rules, rule, near.slice(0, CASES_SHOWN));
    } catch (e) {
      if (!(e instanceof NoAnswerError)) throw e;
      rule.doubt = null;
      say(`${rule.id}: ${e.message}`);
    }
  });
  return { rules: ranked, llm };
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const quoted = (s: string) => s.split("\n").map((l) => `> ${l}`.trimEnd()).join("\n");

/** 人が読む報告。place は、文のある場所の書き方（ファイル名と行など）。AI の文に文の id が出るので、id も添える。 */
export function renderDoubts<R extends Rule>(report: DoubtReport<R>, place: (rule: R) => string = () => ""): string {
  const name = (r: Rule) => oneLine(r.heading) || oneLine(r.text).slice(0, 40);
  const at = (r: R) => `${place(r)} [${r.id}]`.trim();
  const byId = new Map(report.rules.map((r) => [r.id, r]));
  const out = ["# 人が判断に迷いそうな所", "", "この決まりの中で、人が迷って聞きに来そうな文を上から並べた。順位はこの決まりの中だけのもので、確率ではない。理由と読み方は AI が書いたので、決める前に元の文で確かめる。"];
  for (const r of report.rules.filter((r) => r.doubt !== undefined)) {
    out.push("", `## ${r.rank}. ${name(r)}`, "", at(r), "", quoted(r.text || r.heading));
    if (!r.doubt) {
      out.push("", "理由は書けなかった（AI の返事が、決めた形にならなかった）。");
      continue;
    }
    const d = r.doubt;
    out.push("", `- **迷う言葉**: 「${oneLine(d.quote)}」`, `- **迷う理由**: ${oneLine(d.why)}`, `- **割れる場面**: ${oneLine(d.split.facts)}`, `  - 読み方 1: ${oneLine(d.split.reading_a)}`, `  - 読み方 2: ${oneLine(d.split.reading_b)}`);
    for (const id of d.settled_by) out.push(`- **答えがありそうな文**: ${name(byId.get(id)!)}（${at(byId.get(id)!)}）`);
    out.push(`- **聞く相手**: ${oneLine(d.ask_whom)}`, `- **聞くこと**: ${oneLine(d.ask_what)}`);
    if (r.cases.length) out.push("- **ほかに迷いそうな場面**:", ...r.cases.slice(0, 3).map((c) => `  - ${oneLine(`${c.facts} ${c.question}`)}`));
  }
  const rest = report.rules.filter((r) => r.doubt === undefined);
  if (rest.length) out.push("", "## 残りの順位", "", ...rest.map((r) => `${r.rank}. ${name(r)}${r.heading && r.text ? `「${oneLine(r.text).slice(0, 40)}」` : ""}（${at(r)}）`));
  return out.join("\n") + "\n";
}
