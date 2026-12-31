// 比較のための見直し。A か B のどちらかで見つかった課題のそれぞれについて、A と B の全部の試行に同じ聞き方で確かめ直す。
// - 評価役の挙げ忘れを「解消」「新規」と取り違えないために、一覧どうしではなく、試行ごとの確かめの数で比べる。
// - 見直し役には、どの試行が A か B か・どちらで課題が見つかったかを渡さない。
// - 起きうる場面まで進んでいない試行は、「起きなかった」に数えない。
// - 「起きた」は、記録にある事実の id を挙げたものだけ採る。
import { createHash } from "node:crypto";
import { z } from "zod";
import { hasPace, readWork, spentOn, type Work } from "./burden.ts";
import { countLines, dayOf, dayText } from "./burden-compare.ts";
import { retryNote, schemas } from "./judge-json.ts";
import { extractJson } from "./actions.ts";
import { type Cluster, type Finding, timelineWithScreens, renderTimeline, describeEnd, describePeople, describeTarget } from "./judge.ts";
import type { LlmProvider } from "./llm.ts";
import type { WorldParts } from "./parts.ts";
import type { ActorStepRecord, FactBase } from "./records.ts";
import { flat, shownTogether } from "./screen-review.ts";
import { ShownSchema, showsAsk, type Shown } from "./shows.ts";
import { readJson, readJsonl, type RecordStore } from "./store.ts";
import { SpotsSchema, wroteAsk, type Spot } from "./written-lines.ts";

export function describeIssue(sides: { cluster?: Cluster; findings: Finding[] }[]): string {
  const lines = sides.flatMap(({ cluster, findings }) =>
    findings.slice(0, 2).map((f) => `- ${f.signature || cluster?.title || f.title}${f.observed ? `。${f.observed}` : ""}`),
  );
  const fallback = sides.flatMap(({ cluster }) => (cluster ? [`- ${cluster.signatures?.join(" / ") || cluster.title}`] : []));
  // 事実の id は試行ごとに別の意味なので、書かない
  return [...new Set(lines.length ? lines : fallback)].map((l) => l.replace(/(事実\s*)?\bf\d{3,}\b/g, "（記録の事実）").slice(0, 400)).join("\n");
}

export interface RecheckIssue {
  /** 呼び出し側の名前（見直し役には渡さない）。 */
  key: string;
  title: string;
  /** 何が起きる課題か（画面・操作・起きたこと）。 */
  description: string;
  /** 困る人（id）。その人に起きた回だけを、起きた回とする。画面の表示のように、だれが見ても同じ話なら省く。 */
  who?: string;
  /** この記録のこととして画面に出す文（説明と、現場で聞くこと）。1 文ずつ、記録と合うかも確かめる。 */
  told?: string[];
  /** 手間・疲れだけ。挙がった人と用件（trace の case の key）。同じ用件の間に、この記録でどれだけ書き・写し・読み・席を離れたかを、規則で数えて添える。 */
  spent?: { actor: string; cases: string[] };
  /** 挙げた時に引いた画面の文。記録の行には画面の全部が無いので、この記録の画面に同じ文があるかを規則で探す。 */
  screen?: string[];
  /** 書いた時間で測る課題だけ。困る人がこの記録で書いた物を、番号を付けて並べた文（numberedText）。題が言う所を、番号で答えさせる。 */
  written?: string[];
}

/** occurred=起きた / not_occurred=場面まで進んだが起きなかった / not_reached=場面まで進んでいない / unknown=確かめられなかった。 */
export type CheckResult = "occurred" | "not_occurred" | "not_reached" | "unknown";

export interface IssueCheck {
  key: string;
  result: CheckResult;
  /** 起きたことを示す事実。起きなかった回では、比べた仕事を示す事実。 */
  facts: string[];
  reason: string;
  /** 場面まで進んだ回で、課題の題のうち、この記録では本当でない所。無ければ付けない。 */
  differs?: string;
  /** この記録のこととして出す文（told）のうち、記録と違う所。無ければ付けない。 */
  untold?: string;
  /** 起きなかった回で、題の動きに一番近い手の事実。見比べただけの手は入れない。無ければ付けない。 */
  near?: string[];
  /** 起きた回で、課題の題が言うことを示す文。 */
  shows?: Shown[];
  /** 書いた物を渡した課題が起きた回で、題が言う所。決められなければ空。 */
  wrote?: Spot[];
}

export interface TrialRecheck {
  results: IssueCheck[];
  llm: { calls: number; cost_usd: number; wall_ms: number; error?: string };
}

const SYSTEM = `あなたは業務ソフトの使いやすさを調べる記録の確かめ係です。ある職場で人がソフトを使って仕事をした記録 1 回分と、
別に挙がっている「課題」の一覧を受け取ります。一覧の課題が、この記録で実際に起きたかを 1 件ずつ確かめます。
一覧は別の記録から挙がったものも含みます。この記録では起きていないこと・場面まで進んでいないことも普通にあります。

1 件ごとに、次の順で決めます。
1. reached: この記録で、その課題が起きうる場面まで進んだか（その画面を開いた・その操作をした・その状況になった）。
   進んでいなければ false。課題を避けて別の道を通り、その場面に一度も出会わなかったときも false。
2. parts: 場面まで進んだとき、課題の見出し（id の後の 1 文）が言うことを条件に分け、1 つ残らず書いて、条件ごとに記録と比べる。
   誰が・何を・どこに・いつ・いくつ・どうした・何をしなかった・なぜ困るか、のどれも落とさない。見出しの言葉のまま切り、足したり言い換えたりしない。説明の文だけにあることは書かない。
   - say: 見出しから切った、その条件の言葉。
   - facts: その条件がこの記録で本当だと示す、手の行か事実の行の id。しなかったことなら、しないまま先へ進んだ手。
   - words: その行にあることを、記録の言葉のまま短く写す。違うなら、この記録ではどうだったか。
   - lack: say の言葉を 1 つずつ words と比べ、say が言うのに words には出てこないこと・words とは別のことを書く。読む人が考えて補わないと同じにならないなら、それは出てこないこと（似た困りごとでも、言っている中身が別なら書く）。言い方が違うだけで同じことを言っているなら書かない。何も無ければ空文字 ""。
   - ok: lack が空で、words が say のとおりのときだけ true。示す行が無ければ、facts を空にして false。
   - who: say が職場の人の「した・している」動き（開く・開き直す・見比べる・写す・書き直す・送る・席を離れる など）なら、その人の id。動きでなければ空文字 ""。動きの facts には、本当にそれをした手の行の事実の id を挙げる。
     くり返した・やり直したと言うなら、1 回目と 2 回目の両方の手を挙げる。写した・見比べたと言うなら、その元を開いた手と、書いた手の両方を挙げる。足して出した数や自分で考えた文のように、元に書いていない物は、写したことにしない。
3. occurred: ok が false の条件をこの記録のとおりに言い直しても、同じ仕事に、同じ原因の困りごとが残るか。残るなら、人・時刻・日付・数・書き方が違っても true。
   直しが同じで済むかで見分ける。原因や起きたことが違うもの・その困りごとが起きずに済んだものは false。本人の考え（主観）だけでは起きたことにしない。
   起きたことは、手の行と事実の行だけで決める。職場の人の「知っていること」「気をつけていること」や、決まり・依頼の文にそうすると書いてあるだけの動きは、起きたことにしない。
   「〜しないと、〜する」「〜のたびに、〜する」のような見出しは、そうなって、本当にそうした手がある回だけ true。
   長さ・量・途切れずに続くこと・割り込みを言う見出しは、「人ごとの 1 日」の数で確かめる。頼まれ方・物の置き場・知っている人が 1 人だけ、のような職場の作りを言う見出しは、その作りがこの記録にもあり、同じ仕事に人が当たっていれば true。
   「この記録で数えた量」が付いた課題は、見出しが言う量・割合（大半・半分・ほとんど など）と、その人が写した・書いた・読んだ・席を離れたかを、この数で決める。大半・ほとんどは、半分を超えること。どの文が写しに見えるかを、自分で見分けて決めない。
   「困る人」が書いてある課題は、その人に起きたときだけ true。ほかの人だけに起きた回は false。
   見つかった回と量が違うだけなら true。すぐ済んだ・気にならなかった、は false の理由にしない。
- facts: occurred が true なら、見出しのことに当てはまる手の事実の id を 1 つ残らず（同じことが何度もあれば、その全部の手）、false でも reached が true なら比べた仕事を示す事実の id を挙げる（手の見出しの「事実 f…」も使える）。起きたことを示す事実を挙げられないなら occurred は false。
- shows: occurred が true のとき、ok が false の条件をこの記録のとおりに言い直した${showsAsk("見出し")}

- told: 「この記録について画面に出す文」が付いた課題だけ、番号の付いた文の全部に 1 つずつ答える。did には、その文が「した・している」と言う職場の人の動きを、見出しの動きの条件と同じ決まりで 1 つずつ挙げ、その人が本当にそれをした手の行の事実の id を付ける。した手が無ければ facts を空にする。決まりや依頼の文にそうすると書いてあるだけの動き（「〜の決まりにより、〜を見て〜を作る」など）も、した手が無ければ空にする。動きを言わない文（量・時刻・決まりの中身だけの文）は、did を空にする。
  seen に、その文が言う動き・数・時刻・人・物・決まりを示す手や文を、記録の言葉のまま短く書く。その全部が合っていれば ok を true、違う所か、示す物が記録に無い所が 1 つでもあれば false にし、seen に「文の言葉」: この記録ではどうだったか、を書く。
  「〜だけ」「どれも」「毎回」「〜は無い」と言い切る所は、当てはまる手と連絡の全部で確かめる。決まりや知っていることを言う所は、どの書類・どの画面・だれの決まりかまで合わせる。
  聞くことは、したこととして前提にしている動きと物（この 1 日より前にしたことも）が記録にあるかを見て、その動きを did に挙げる（「〜する間に、何回行き来しますか」なら、行き来した）。ふだんのやり方や回数を尋ねるだけの所は、違う所にしない。聞く相手（「〜 へ」）がしていないことを、その人がしたとして聞いていれば、違う所に入れる。
  「人ごとの 1 日」の字の数は、ログインの入力なども入れた合計なので、1 つの文や返事の字の数として書いてあれば違う所に入れる。分や字の数の四捨五入の違いと、直し方の見立ては、違う所にしない。

答えは JSON だけ（前後に説明を書かない）。一覧の全部の id に 1 件ずつ答える:
{"results":[{"id":"p1","reached":true,"parts":[{"say":"表を開き直した","who":"sato","facts":["f0012","f0042"],"words":"表.txt を 2 度開いた","lack":"","ok":true},{"say":"数が決まりと合わないまま","who":"","facts":["f0042"],"words":"…","lack":"","ok":true}],"occurred":true,"facts":["f0042"],"reason":"この記録で起きたことを短く","told":[{"no":1,"did":[{"act":"表を写した","facts":["f0042"]}],"seen":"…","ok":true}],"shows":[{"fact":"f0012","quote":"…","key":"…"},{"fact":"f0042","quote":"","lacks":"…"}]}]}`;

/** 数えて出すことの無い、日付と金額。数字と単位の間の空き・桁の区切りは見ない。 */
const FIXED = /\d+月(?:\d+日)?|\d+(?:\.\d+)?[万千]?円/g;
const plain = (s: string) => s.normalize("NFKC").replace(/\\n|\s/g, "").replace(/(?<=\d),(?=\d{3})/g, "");
/** 文が挙げる日付と金額のうち、記録のどこにも書いていないもの。 */
export const unwritten = (text: string, record: string): string[] => [...new Set(plain(text).match(FIXED) ?? [])].filter((x) => !record.includes(x));

const DidSchema = z.array(z.object({ act: z.string(), facts: z.array(z.string()).default([]) })).default([]).catch([]);

const AnswerSchema = z.object({
  id: z.string(),
  reached: z.boolean(),
  occurred: z.boolean(),
  facts: z.array(z.string()).default([]),
  reason: z.string().default(""),
  /** 見出しの条件。1 つも無ければ、記録と比べていない。 */
  parts: z.array(z.object({ say: z.string(), who: z.string().default(""), facts: z.array(z.string()).default([]), words: z.string().default(""), lack: z.string().default(""), ok: z.boolean() })).default([]).catch([]),
  told: z.array(z.object({ no: z.number(), did: DidSchema, seen: z.string().default(""), ok: z.boolean() })).default([]).catch([]),
  shows: z.array(ShownSchema).optional().catch(undefined),
  wrote: SpotsSchema,
});

/** 1 回の呼び出しで確かめる課題の数。 */
const PER_CALL = 10;

/** 並び順から、どちらの側で見つかった課題かが分からないように、中身で決まる順にする。 */
const blindOrder = (issues: RecheckIssue[]) =>
  [...issues].sort((a, b) => {
    const h = (x: RecheckIssue) => createHash("sha1").update(`${x.title}\n${x.description}`).digest("hex");
    return h(a).localeCompare(h(b));
  });

/** 量で決まる見出しを、AI に数えさせない。挙がった用件に当たっていた間の量を、1 行で渡す。 */
export function spentLine(work: Work, { actor, cases }: NonNullable<RecheckIssue["spent"]>): string {
  if (!work.days.some((d) => d.actor === actor)) return "";
  const min = (ms: number) => `${Math.round(ms / 6_000) / 10} 分`, { pace: p, away } = spentOn(work, actor, cases);
  const share = p.typed_chars ? `、うち見て写す ${p.copied_chars} 字＝${Math.round((p.copied_chars / p.typed_chars) * 100)}%` : "";
  return `
この記録で数えた量（${actor} が、この課題の用件に当たっていた間）: 書く ${p.typed_chars} 字（${min(p.type)}${share}）、読む ${p.read_chars} 字（${min(p.read)}）、席を離れる ${away.length} 回（${min(away.reduce((n, m) => n + m, 0) * 60_000)}）`;
}

/** 書いた時間で測る課題に添える、書いた物の全文と、答え方。 */
const writtenText = (open: { id: string; issue: RecheckIssue }[]) => {
  const ask = open.filter((o) => o.issue.written);
  return ask.length ? `\n\n## 書いた物（${ask.map((o) => o.id).join("・")} だけが使う）\n${ask.map((o) => o.id).join("・")} が起きたなら、その答えに "wrote" を足す。${wroteAsk("見出し")}\n\n${[...new Set(ask.flatMap((o) => o.issue.written!))].join("\n\n")}` : "";
};

/** 1 試行の記録で、課題の一覧を確かめる。 */
export async function recheckTrial(store: RecordStore, issues: RecheckIssue[], llm: LlmProvider, parts: WorldParts, batchSize = PER_CALL): Promise<TrialRecheck> {
  const facts = readJsonl<FactBase>(store, "facts.jsonl");
  const steps = readJsonl<ActorStepRecord>(store, "actors.jsonl");
  const meta: any = readJson(store, "run_meta.json") ?? {};
  const world: any = readJson(store, "resolved_world.json")?.world ?? null;
  const factIds = new Set(facts.map((f) => f.id));
  /** 人がしたことの事実。届いた連絡や、台本の出来事は入れない。 */
  const deeds = new Set(facts.filter((f) => f.step !== undefined || f.type === "work_time").map((f) => f.id));
  const work = hasPace(store) ? [readWork(store)] : [];
  const { rows, screens } = timelineWithScreens(store, world, parts, facts, steps);
  const shownOn = (quote: string) => screens.filter((s) => flat(s.text).includes(flat(quote)));
  /** 引いた文の全部が同じ画面に出た手。表示の話は、これだけで起きたと言える。 */
  const shownAt = ({ screen }: RecheckIssue) => (screen?.length ? screens.find((s) => shownTogether(s, screen)) : undefined);
  const screenText = ({ screen = [] }: RecheckIssue) => screen.map((q) => {
    const on = shownOn(q);
    return `\n画面の文「${flat(q)}」: ${on.length ? `この記録では、${on.slice(0, 3).map((s) => `手 #${s.step}（事実 ${s.fact}）で ${s.actor} が見た画面`).join("・")}に出ている` : "この記録の画面には、同じ文が無い"}`;
  }).join("");
  const spentText = ({ spent }: RecheckIssue) => (spent && work.length ? spentLine(work[0], spent) : "");
  const head = `## 対象のソフトと道具
${describeTarget(world, parts)}

${describePeople(world)}

## 終わり方
${describeEnd(meta.stop_reason)}
${work.length ? `\n## 人ごとの 1 日（記録の時刻と字の数から、決まった数え方で数えたもの）\n${dayText(dayOf(work))}\n${countLines(work[0])}\n` : ""}
## 記録（時刻順）
${renderTimeline(rows).text}`;
  const record = plain([facts, steps, world].map((x) => JSON.stringify(x)).join("\n"));
  const absent = (text: string) => unwritten(text, record).map((x) => `「${x}」: この記録のどこにも書いていない`);
  const usage: TrialRecheck["llm"] = { calls: 0, cost_usd: 0, wall_ms: 0 };
  const done = new Map<string, IssueCheck>();
  const ordered = blindOrder(issues);
  for (let from = 0; from < ordered.length; from += batchSize) {
    let open = ordered.slice(from, from + batchSize).map((issue, i) => ({ id: `p${from + i + 1}`, issue }));
    let note = "", broken = "";
    for (let attempt = 0; attempt < 2 && open.length; attempt++) {
      const list = open.map((o) => `### ${o.id}: ${o.issue.title}\n${o.issue.who ? `困る人: ${o.issue.who}\n` : ""}${o.issue.description}${spentText(o.issue)}${screenText(o.issue)}${o.issue.told ? `\nこの記録について画面に出す文:${o.issue.told.map((x, i) => `\n  ${i + 1}. ${x}`).join("")}` : ""}`).join("\n\n");
      const r = await llm.complete({ actorId: "recheck", responseSchema: schemas.recheck, system: SYSTEM, prompt: `${head}\n\n## 確かめる課題\n${list}${writtenText(open)}\n\nきまりどおりの JSON で答えてください。${note}` });
      usage.calls++;
      usage.cost_usd += r.costUsd;
      usage.wall_ms += r.wallMs;
      let raw: any = null;
      try {
        if (r.error) throw new Error(r.error);
        raw = extractJson(r.text);
        broken = "";
      } catch (e) {
        broken = (e as Error).message;
        note = retryNote(r.text, e);
        continue;
      }
      for (const item of (Array.isArray(raw?.results) ? raw.results : []) as unknown[]) {
        const p = AnswerSchema.safeParse(item);
        if (!p.success) continue;
        const target = open.find((o) => o.id === p.data.id);
        if (!target) continue;
        const sight = shownAt(target.issue);
        if (sight) Object.assign(p.data, { reached: true, occurred: true, facts: [...new Set([sight.fact, ...p.data.facts])] });
        const good = p.data.facts.filter((id) => factIds.has(id));
        if (p.data.occurred && (!p.data.reached || !good.length || (!sight && !p.data.parts.length))) continue;
        // 示す行の無い条件と、した手が記録に無い動きは、AI が合うと答えていても題と違う所に入れる。題を直す係が、その言葉を落とすか、回を数から外す
        const did = (ids: string[]) => ids.some((id) => deeds.has(id));
        const undone = (acts: z.infer<typeof DidSchema>) => acts.filter((d) => !did(d.facts)).map((d) => `「${d.act}」: それをした手が、この記録に無い`);
        const wrong = p.data.parts.flatMap(({ say, who, facts: ids, words, lack, ok }) =>
          !ok || lack.trim() ? [`「${say}」: ${[words, lack].filter(Boolean).join("。無いのは、") || "この記録では確かめられない"}`] : who && !did(ids) ? undone([{ act: say, facts: ids }]) : ids.some((id) => factIds.has(id)) ? [] : [`「${say}」: それを示す行が、この記録に無い`]);
        const differs = [...wrong, ...(p.data.occurred ? absent(target.issue.title) : [])].join("\n");
        // 画面に出す文は、AI の答えが欠けた行も含めて、1 行ずつ全部を照らす
        const untold = (target.issue.told ?? []).flatMap((line, i) => {
          const wrong = [...p.data.told.filter((x) => x.no === i + 1).flatMap(({ did, seen, ok }) => [...(ok ? [] : [seen]), ...undone(did)]), ...absent(line)];
          return wrong.length ? `${line} → ${wrong.join("、")}` : [];
        }).join("\n");
        const near = p.data.occurred ? [] : good.filter((id) => p.data.parts.some((x) => x.who && deeds.has(id) && x.facts.includes(id)));
        done.set(target.issue.key, {
          key: target.issue.key,
          result: p.data.occurred ? "occurred" : p.data.reached ? "not_occurred" : "not_reached",
          facts: p.data.reached ? good : [],
          reason: p.data.reason,
          ...(p.data.reached && differs ? { differs } : {}),
          ...(untold ? { untold } : {}),
          ...(near.length ? { near } : {}),
          ...(p.data.occurred && p.data.shows?.length ? { shows: p.data.shows } : {}),
          ...(p.data.occurred && target.issue.written ? { wrote: p.data.wrote } : {}),
        });
      }
      open = open.filter((o) => !done.has(o.issue.key));
      if (open.length) note = `\n（前の答えは、${open.map((o) => o.id).join("・")} が欠けていたか、起きたとしながら記録にある事実の id か parts がありませんでした）`;
    }
    if (broken) usage.error = broken;
  }
  usage.cost_usd = Math.round(usage.cost_usd * 1e5) / 1e5;
  return { results: issues.map((i) => done.get(i.key) ?? { key: i.key, result: "unknown", facts: [], reason: usage.error ?? "答えが揃わなかった" }), llm: usage };
}

export interface IssueCounts {
  /** 試行の数。 */
  trials: number;
  /** 起きた回。 */
  k: number;
  /** 起きうる場面まで進んだ回（判定の分母）。 */
  reached: number;
  not_reached: number;
  unknown: number;
}

export function countChecks(rechecks: TrialRecheck[], key: string): IssueCounts {
  const c: IssueCounts = { trials: rechecks.length, k: 0, reached: 0, not_reached: 0, unknown: 0 };
  for (const t of rechecks) {
    const r = t.results.find((x) => x.key === key)?.result ?? "unknown";
    if (r === "occurred") c.k++;
    if (r === "occurred" || r === "not_occurred") c.reached++;
    else if (r === "not_reached") c.not_reached++;
    else c.unknown++;
  }
  return c;
}
