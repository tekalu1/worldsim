// 画面と書き出しに出す課題を、記録・評価役のまとまり・決まりの迷いから組み立てる。新しい AI の呼び出しはしない。
// 時刻は仮想ミリ秒、長さは分。
import { dayAsRecorded } from "./burden.ts";
import type { DoubtReport } from "./doubts.ts";
import { checker, length, titleOf } from "./issue-check.ts";
import { caseTitle, citedSteps, daysOf, docsOf, findIn, lostIn, measure, messageOf, quotedIn, repeats, sheetsOf, talkOf, took, typedIn, WORTH_MIN, type Found, type TrialRecord } from "./issue-finds.ts";
import type { Cluster, Finding, RunJudgement } from "./judge.ts";
import { minutesLost, type PaperReport, type PaperTrouble } from "./intake.ts";
import { withNames } from "./names.ts";
import type { RuleText } from "./rules-text.ts";
import { wordsAt } from "./shows.ts";
import { SLOW_REPLY_MIN } from "./work-flow.ts";

/** 手間・疲れ・迷い・行き違い・アプリ（画面や動きのつまずき）。 */
export type IssueKind = "effort" | "strain" | "doubt" | "gap" | "app";
/** 大きさの記号と単位。1 つの記号の単位は 1 つ。時間の記号は、何に使った時間かを表す。 */
interface UnitOf {
  copy: "min_per_day"; type: "min"; find: "min"; read: "min"; wait: "min"; away: "min"; late: "min"; stretch: "min";
  interrupt: "times"; due: "times"; asked: "times"; blocked: "trials"; ways: "ways"; unseen: null; told: "min";
}
export type Size = { [K in keyof UnitOf]: { of: K; value: number; unit: UnitOf[K] } }[keyof UnitOf];
/** 見せる 1 行。words は、題の決め手になる言葉の位置。 */
export interface Line { name?: string; text: string; words?: [number, number][] }
export interface Doc { title: string; place: "file" | "mail" | "app"; fields: Line[]; lacks?: Lack[] }
/** 記録に無いと確かめたこと。書類や連絡の文（fields・text）には混ぜない。人は社員の id か、職場の外の人の名前。before は、その物を書く前に限った話のときの、物の名前。 */
export type Lack =
  | { of: "word"; word: string }
  /** after は、自分で書いた（書き直した）後に開いていないとき。 */
  | { of: "open"; who: string; after?: "write" | "rewrite"; before?: string }
  /** word があれば、連絡はあったが、その言葉が無い。both は、to から from への連絡にも無い。 */
  | { of: "send"; from: string; to: string; word?: string; both?: true; before?: string };
export interface Message { from: string; to: string; at: number; text: string; words?: Line["words"]; lacks?: Lack[]; /** 見た時刻。最後まで開かなければ null。記録に無ければ入れない。 */ seen?: number | null; place: "mail" | "voice" | "file" | "app"; ref: { trial: number; step?: number; facts: string[] } }
export type Evidence =
  /** actor は書いた人。outputs の of は、min が課題の大きさ（size.of）のどの量に入っているか。入っていない分（減らせない分・書き終えるまでの全部の時間など）は null。前の分析には無い。 */
  | { type: "docs"; trial: number; actor: string; sources: Doc[]; outputs: { doc: Doc; min: number; act: "copy" | "type" | "find"; of?: Size["of"] | null }[]; times: number }
  | { type: "messages"; trial: number; people: string[]; list: (Message | { own: string; at: number; text: string; words?: Line["words"]; lacks?: Lack[]; act: string })[]; wait_min?: number }
  | { type: "day"; trial: number; actor: string; from: number; to: number; span: { from: number; to: number; /** 休むと遅れる用件・締め切りの重なる用件の題。 */ cases?: string[] } }
  /** 文書の中の文。at は、決まりの文書なら文の番号（RuleView の clauses の id）、ほかの資料なら書いてある所。 */
  | { type: "source"; doc: string; at: string; quote: string }
  | { type: "screen"; trial: number; shots: string[] };
export interface Issue {
  id: string; kind: IssueKind; title: string;
  /** 困る人・仕事（用件の題）。 */
  actor: string | null; work: string | null;
  /** 仕事が、口で言った件名の無い発言から始まるとき: 話した人と相手（社員は id、職場の外の人は名前）。 */
  said?: { from: string; to: string[] };
  size: Size;
  /** 大きさに数えた所の、1 日の中の位置（evidence の回）。割り込みは届いた時刻（from と to が同じ）、席を立つ課題は立った 1 回ずつ。画面は、ここをそのまま 1 日の線に置く。 */
  counted?: { from: number; to: number }[];
  evidence: Evidence | null;
  /** 次に現場で聞くこと。 */
  asks: { to: string; text: string }[];
  /** 起きた回・全部の回。 */
  trials: number[]; n: number;
  refs: { trial: number; steps: number[]; facts: string[] }[];
  /** 評価役のまとまりから来たもの。 */
  cluster?: string;
  /** 題だけでは分からないときの、その回で起きていることの説明。 */
  note?: { trial: number; text: string };
  /** 並べるのに使った値を、1 番を 1 とした割合（0〜1）。order が付ける。1 番の値が 0 なら無い。 */
  weight?: number;
  /** どこで見つけたか（資料から作った職場だけ）。run: 動かして。paper: 資料に。both: 両方。elsewhere: よその職場の資料に。 */
  seen?: "run" | "paper" | "both" | "elsewhere";
  /** 資料の中の、同じ困りごとの文。 */
  paper?: { source: string; doc: string; at: string; quote: string }[];
  /** この課題が上に立っている推測。path は、職場の項目のパス（根拠の表の鍵）。 */
  guess?: { text: string; path?: string }[];
  /** 表に出さず畳んでおくもの。 */
  folded?: true;
}
export const SEEN_TEXT = { run: "動かして", paper: "資料に", both: "両方", elsewhere: "よそで" } as const;
/** 決まりの文書と、迷いの結果。 */
export interface RuleView { doc: string; clauses: { id: string; text: string; words?: [number, number][]; level: 0 | 1 | 2 | 3; scene?: string; ways?: { text: string; who?: string }[]; asks?: { to: string; text: string }[] }[] }
/** 人ごとの 1 日の線（試行ごと）。 */
export interface DayView { trial: number; actor: string; acts: { from: number; to: number; act: "read" | "type" | "copy" | "think" | "operate" | "speak" | "wait" | "away" | "rest"; title: string | null; steps: number[] }[]; interrupts: number[]; dues: number[]; strain: { t: number; v: number }[] }
export interface IssueView { issues: Issue[]; rules: RuleView[]; days: DayView[] }

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[(xs.length - 1) >> 1];

/** 並べる前の課題。loss は、起きた回に失った分: その課題が無ければ要らなかった時間（分）。 */
export interface Weighed {
  issue: Omit<Issue, "id">;
  loss: number;
  /** 起きる割合。省くと、起きた回の割合。 */
  rate?: number;
}

/** 並び: 1 回あたりに失う分（起きた割合 × 失った分）の多い順。よその職場の話と、畳むものは後ろ。画面の棒の長さ（weight）も、同じ値からここで付ける。並べ方を替えるときは、ここだけを替える。 */
export function order(all: Weighed[]): Weighed[] {
  const cost = ({ issue, loss, rate }: Weighed) => (rate ?? (issue.n ? issue.trials.length / issue.n : 0)) * loss;
  const back = ({ issue }: Weighed) => (issue.folded ? 2 : issue.seen === "elsewhere" ? 1 : 0);
  const sorted = [...all].sort((a, b) => back(a) - back(b) || cost(b) - cost(a) || b.issue.trials.length - a.issue.trials.length);
  const top = Math.max(0, ...sorted.map(cost));
  return top > 0 ? sorted.map((w) => ({ ...w, issue: { ...w.issue, weight: cost(w) / top } })) : sorted;
}

/** 同じ出来事かを見る印。手の番号と、手から出ていない事実（外から届いた連絡など）の id。 */
type Marks = Map<number, Set<string>>;
function marksOf(records: Map<number, TrialRecord>, refs: Issue["refs"]): Marks {
  return new Map(refs.map(({ trial, steps, facts }) => {
    const stepOf = new Map(records.get(trial)?.facts.map((f) => [f.id, f.step]));
    return [trial, new Set([...steps.map((s) => `手 ${s}`), ...facts.map((id) => (stepOf.get(id) ? `手 ${stepOf.get(id)}` : id))])];
  }));
}
/** 同じ回で、少ない方の印の半分以上が重なるか。 */
function overlap(a: Marks, b: Marks): number {
  return Math.max(0, ...[...a].map(([trial, x]) => {
    const y = b.get(trial);
    return y && x.size && y.size ? [...x].filter((m) => y.has(m)).length / Math.min(x.size, y.size) : 0;
  }));
}
const SAME_EVENT = 0.5;

/** 記録から拾った出来事を、試行をまたいで 1 件にする。 */
function gather(found: Found[], n: number, name: (id: string) => string): Weighed[] {
  const groups = new Map<string, Found[]>();
  for (const f of found) groups.set(f.key, [...(groups.get(f.key) ?? []), f]);
  return [...groups.values()].flatMap((all) => {
    const trials = [...new Set(all.map((f) => f.trial))].sort((a, b) => a - b);
    // 1 日の疲れは、その回の並び方の偶然でも出る。半分より多くの回で起きたものだけを言う
    if (all[0].kind === "strain" && trials.length * 2 <= n) return [];
    // 根拠は、大きさが真ん中の回のもの。題は、どの回でも本当になる言い方にする。1 回に何度も起きたら、その中の一番大きいもの
    const top = trials.map((trial) => all.filter((f) => f.trial === trial).reduce((a, b) => (b.loss > a.loss ? b : a)));
    const mid = median(top.map((f) => f.size.value));
    const { kind, actor, work, size, counted, evidence, asks } = top.find((f) => f.size.value === mid)!;
    const title = titleOf(top.map((f) => f.claim), actor, name);
    const refs = trials.map((trial) => {
      const mine = all.filter((f) => f.trial === trial);
      return { trial, steps: [...new Set(mine.flatMap((f) => f.steps))], facts: [...new Set(mine.flatMap((f) => f.facts))] };
    });
    return [{ issue: { kind, title, actor, work, size, ...(counted ? { counted } : {}), evidence, asks, trials, n, refs }, loss: median(top.map((f) => f.loss)) }];
  });
}

/** 失った時間を記録で測れない課題を並べる値（分）。先へ進めない・人の手を借りる・間違いや抜けが直されないまま終わるのは、課題と呼ぶ手間の下限と同じ重さとし、途中で直したものと小さな引っかかりは、測れた時間より上に来ないようにする。 */
const UNMEASURED: Record<Finding["effect"], number> = { goal_not_reached: WORTH_MIN, needed_help: WORTH_MIN, left_wrong: WORTH_MIN, detour: 1, minor: 1, screen_only: 1 };

/** まとまりの大きさと、並べる値。失った時間を記録で測り、測れなければ時間を言わずに、起きた回の数か、見ていないことを言う。 */
function weigh(kind: IssueKind, members: { trial: number; f: Finding }[], happened: number, records: Map<number, TrialRecord>): { size: Size; loss: number } {
  const lost = members.map(({ trial, f }) => lostIn(records.get(trial)!, f));
  const most = (["wait", "type", "copy", "find"] as const).map((of) => took(of, median(lost.map((x) => x[of])))).reduce((a, b) => (b.loss > a.loss ? b : a));
  const loss = members.reduce((n, { f }) => n + UNMEASURED[f.effect], 0) / members.length; // 先へ進めなかった回・間違いが残った回の割合だけ重くする
  if (most.loss >= loss) return most;
  // 挙げた回の全部で、開かれないまま終わった連絡があるときだけ
  const unseen = kind === "gap" && members.length === happened && members.every(({ trial, f }) => citedMessages(records.get(trial)!, f).some((m) => m.seen === null));
  return { size: unseen ? { of: "unseen", value: 1, unit: null } : { of: "blocked", value: happened, unit: "trials" }, loss };
}

/** 評価役のまとまりを課題の形にする。根拠は、まとまりが挙げた手と事実から引く。 */
function fromCluster(c: Cluster, j: RunJudgement, records: Map<number, TrialRecord>, ok: ReturnType<typeof checker>): Weighed | undefined {
  const members = c.members.flatMap((m) => {
    const f = j.trials.find((t) => t.trial === m.trial)?.findings[m.index];
    return f && ok({ trial: m.trial, actor: f.actor, steps: f.steps, facts: f.evidence.facts, said: f.observed }) ? [{ trial: m.trial, f }] : [];
  });
  if (!members.length) return undefined;
  const { trial, f } = members[0];
  const record = records.get(trial)!;
  // 評価役が社員でない人を挙げたら、挙げた手を一番多くした社員にする
  const known = f.actor && record.trace.people.some((p) => p.id === f.actor);
  const actor = known ? f.actor! : most(record.steps.filter((s) => f.steps.includes(s.step)).map((s) => s.actor)) ?? null;
  // 最初の一覧に無く、見直して見つかった回。別の人の話なら、同じ課題には数えない
  const later = (c.rechecks ?? []).filter((x) => x.result === "occurred" && !members.some((m) => m.trial === x.trial) && ok({ trial: x.trial, actor, steps: [], facts: x.facts }));
  const refs = [...members.map((m) => ({ trial: m.trial, steps: m.f.steps, facts: m.f.evidence.facts })), ...later.map((x) => ({ trial: x.trial, steps: [], facts: x.facts }))].sort((a, b) => a.trial - b.trial);
  // 手間と呼ぶのは、回り道をしたか、同じことの繰り返しが記録にあるときだけ。書き落としや計算の間違いは、やり直しの種類でも手間ではない
  const again = members.some((m) => m.f.effect === "detour" || repeats(records.get(m.trial)!, m.f.steps, m.f.evidence.facts));
  const work = members.map((m) => m.f.work_process_kind).find(Boolean);
  const kind: IssueKind = c.cause !== "work_process" ? "app" : work === "duplicate_or_rework" && again ? "effort" : "gap";
  const { size, loss } = weigh(kind, members, refs.length, records);
  const about = most([
    ...record.trace.segments.flatMap((s) => (s.case === null ? [] : s.steps.filter((x) => citedSteps(record, f.steps, f.evidence.facts).includes(x)).map(() => s.case!))),
    ...record.trace.productions.filter((p) => p.source.facts.some((x) => f.evidence.facts.includes(x))).flatMap((p) => record.trace.cases.find((x) => x.messages.includes(p.id))?.key ?? []),
  ]);
  const evidence = evidenceOf(kind, members.map((m) => ({ f: m.f, r: records.get(m.trial)! })));
  const text = (s: string) => withNames(record.people, s);
  return {
    issue: {
      kind, title: text(c.title), actor, work: about ? caseTitle(record, about) : null,
      size, evidence, asks: (f.asks ?? []).map((a) => ({ to: record.who(a.to), text: text(a.text) })),
      trials: refs.map((x) => x.trial), n: c.n, refs, cluster: c.id,
    },
    loss,
  };
}

/** AI が 1 日を見て挙げた負担を課題の形にする。大きさは、挙げた仕事の間に記録で測った量。ほかの回は、同じ用件で同じ量が半分以上出ていれば、起きた回に数える。 */
function fromBurden(b: NonNullable<RunJudgement["burdens"]>[number], records: TrialRecord[], ok: ReturnType<typeof checker>): Weighed | undefined {
  const shown = records.find((r) => r.trial === b.trial);
  if (!shown?.work) return undefined;
  const keys = [...new Set(b.spans.map((s) => s.case))];
  const seen = (r: TrialRecord) => {
    const spans = r === shown ? b.spans : r.work?.days.some((d) => d.actor === b.actor) ? dayAsRecorded(r.work, b.actor).slots.filter((s) => keys.includes(s.case)) : [];
    const { size, counted, loss } = spans.length ? measure(r, b.actor, spans, b.count) : { loss: 0 };
    const steps = r.steps.filter((s) => s.actor === b.actor && s.pace && spans.some((x) => s.t > x.from && (s.began ?? s.t) < x.to)).map((s) => s.step);
    return { r, size, counted, loss, steps, amount: size?.value ?? loss };
  };
  const own = seen(shown);
  const refs = records.map((r) => (r === shown ? own : seen(r)))
    .filter((x) => (x === own || (own.amount > 0 && x.amount * 2 >= own.amount)) && ok({ trial: x.r.trial, actor: b.actor, steps: x.steps, facts: [], ...(x === own ? { said: b.text } : {}) }))
    .map((x) => ({ trial: x.r.trial, steps: x.steps, facts: [] }));
  // 1 日の疲れは、その回の並び方の偶然でも出る。記録から拾うときと同じく、半分より多くの回で起きたものだけを言う
  if (!refs.some((x) => x.trial === shown.trial) || (b.kind === "strain" && refs.length * 2 <= records.length)) return undefined;
  const span = { from: Math.min(...b.spans.map((s) => s.from)), to: Math.max(...b.spans.map((s) => s.to)) };
  const text = (s: string) => withNames(shown.people, s);
  const { slots } = dayAsRecorded(shown.work, b.actor);
  const { found } = quotedIn(shown, b.kind === "effort" ? b.quotes.map((quote) => ({ fact: "", quote })) : []);
  // 席を離れてした仕事は書類ではないので、時刻の順に見せる
  const share = own.size?.of === "type" ? typedIn(shown, b.actor, own.steps) : undefined;
  const docs = !found.length ? null : (found.some((q) => q.deed) && talkOf(shown, found)) || sheetsOf(shown, found, b.actor, share);
  // 引用は負担の元になる文なので、その仕事で書いた物は、名前とかかった時間だけを添える
  if (docs?.type === "docs" && !docs.outputs.length) Object.assign(docs, { actor: b.actor, outputs: docsOf(shown, own.steps, [], share)?.outputs ?? [] });
  return {
    issue: {
      kind: b.kind, title: text(b.title), note: { trial: shown.trial, text: text(b.text) }, actor: b.actor,
      work: keys.length === 1 && shown.trace.cases.some((c) => c.key === keys[0]) ? caseTitle(shown, keys[0]) : null,
      size: own.size ?? { of: "blocked", value: refs.length, unit: "trials" }, ...(own.counted ? { counted: own.counted } : {}),
      evidence: docs ?? { type: "day", trial: shown.trial, actor: b.actor, from: slots[0].from, to: slots.at(-1)!.to, span },
      asks: [{ to: b.actor, text: text(b.ask) }], trials: refs.map((x) => x.trial), n: records.length, refs,
    },
    loss: own.loss,
  };
}

/** 一番多く出る値。同じ数なら、先に出た方。 */
function most(xs: string[]): string | undefined {
  const n = new Map<string, number>();
  for (const x of xs) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/** 挙げられた手と事実にある連絡。 */
const citedMessages = (r: TrialRecord, f: Finding) => r.trace.productions
  .filter((p) => p.status === "committed" && p.to?.length && (p.source.facts.some((id) => f.evidence.facts.includes(id)) || f.steps.includes(p.source.step!)))
  .map((p) => messageOf(r, p));

/** 根拠は、題を示す引用が記録と一番よく合った回から取る。どの回の引用も使えなければ、初めの回で挙げられた物の名前だけを見せる。アプリのつまずきは、画面を見せる。 */
function evidenceOf(kind: IssueKind, members: { f: Finding; r: TrialRecord }[]): Evidence | null {
  if (kind !== "app") {
    const [best] = members.map(({ f, r }) => ({ r, ...quotedIn(r, f.evidence.shows ?? []), who: f.actor })).filter((x) => x.found.length).sort((a, b) => a.missed - b.missed);
    if (best) return talkOf(best.r, best.found) ?? sheetsOf(best.r, best.found, best.who);
  }
  const [{ f, r }] = members;
  const shots = f.evidence.screenshots.length ? f.evidence.screenshots : r.steps.flatMap((s) => (f.steps.includes(s.step) && s.screenshot ? [s.screenshot] : []));
  const screen: Evidence | null = shots.length ? { type: "screen", trial: r.trial, shots: [...new Set(shots)].slice(0, 4) } : null;
  if (kind === "app") return screen;
  const near = citedSteps(r, f.steps, f.evidence.facts);
  const wrote = r.trace.productions.some((p) => p.status === "committed" && (p.place.kind === "file" || p.place.kind === "app") && near.includes(p.source.step!));
  const list = citedMessages(r, f);
  const open = f.work_process_kind === "waiting_for_confirmation" || list.some((m) => m.seen === null);
  const docs = kind === "effort" || (wrote && !open) ? docsOf(r, f.steps, f.evidence.facts) : null;
  // 書いた後に届いた連絡の話には、元の資料が無い。連絡の方を見せる
  if (docs && (docs.sources.length || !list.length)) return docs;
  return list.length ? { type: "messages", trial: r.trial, people: [...new Set(list.flatMap((m) => [m.from, m.to]))], list: list.map((m) => ({ ...m, text: m.text.split("\n")[0] })) } : screen;
}

/** 同じ種類で同じ出来事を指すものを 1 件にする。題・回・大きさ・失った分・根拠は、どれか 1 つのものをそのまま使う（題の言うことが起きた回だけを数える）。起きた回の多い方を取り、同じなら記録から拾った方を取る。 */
function merge(recorded: Weighed[], judged: Weighed[], artifacts: Issue["refs"][], records: Map<number, TrialRecord>): Weighed[] {
  const marks = new Map(recorded.map((w) => [w, marksOf(records, w.issue.refs)]));
  const simulated = artifacts.map((refs) => marksOf(records, refs));
  // 1 日の疲れは多くの手にまたがるので、1 つの出来事とは比べない
  const events = recorded.filter((w) => w.issue.kind !== "strain");
  const real = events.filter((w) => !simulated.some((m) => overlap(marks.get(w)!, m) >= SAME_EVENT));
  const left = new Set(real);
  const out = recorded.filter((w) => w.issue.kind === "strain");
  for (const c of judged) {
    const mine = marksOf(records, c.issue.refs);
    const same = [...left].filter((w) => w.issue.kind === c.issue.kind).map((w) => ({ w, v: overlap(marks.get(w)!, mine) })).filter((x) => x.v >= SAME_EVENT).sort((a, b) => b.v - a.v || b.w.loss - a.w.loss).map((x) => x.w);
    if (!same.length) {
      out.push(c);
      continue;
    }
    for (const w of same) left.delete(w);
    const { issue, loss } = [...same, c].reduce((a, b) => (b.issue.trials.length > a.issue.trials.length ? b : a));
    const refs = issue.refs.map((x) => {
      const all = [...same, c].flatMap((w) => w.issue.refs.filter((y) => y.trial === x.trial));
      return { trial: x.trial, steps: [...new Set(all.flatMap((y) => y.steps))], facts: [...new Set(all.flatMap((y) => y.facts))] };
    });
    out.push({ issue: { ...issue, refs, cluster: c.issue.cluster }, loss });
  }
  return [...out, ...left];
}

// ---- 決まりの迷い ----

const DOUBTS_SHOWN = 3;

const docOf = (path: string) => path.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, "");

export function rulesOf(report: DoubtReport<RuleText>): RuleView[] {
  const docs = new Map<string, DoubtReport<RuleText>["rules"]>();
  for (const r of report.rules) docs.set(r.path, [...(docs.get(r.path) ?? []), r]);
  // 印の濃さは、理由の付いた上位を 3 つに分ける。点は確率ではないので、順番だけを使う
  const top = report.rules.filter((r) => r.doubt).sort((a, b) => a.rank - b.rank);
  const level = (r: (typeof top)[number]) => (top.includes(r) ? ((3 - Math.floor((top.indexOf(r) * 3) / top.length)) as 1 | 2 | 3) : 0);
  return [...docs].map(([path, rules]) => ({
    doc: docOf(path),
    clauses: rules.sort((a, b) => a.line - b.line || Number(a.id.slice(1)) - Number(b.id.slice(1))).map((r) => {
      const text = (r.text || r.heading).replace(/^\s*(?:[-*+#]+\s+|[・●■○]\s*)/, ""); // 箇条書きと見出しの印は、文の中身ではない
      const words = r.doubt && wordsAt(text, r.doubt.quote);
      return {
        id: r.id, text, level: level(r),
        ...(words ? { words: [words] } : {}),
        ...(r.doubt ? { scene: r.doubt.split.facts, ways: [{ text: r.doubt.split.reading_a }, { text: r.doubt.split.reading_b }], asks: [{ to: r.doubt.ask_whom, text: r.doubt.ask_what }] } : {}),
      };
    }),
  }));
}

/** 上位の迷いを課題にする。答えがほかの文に書いてあるものは、聞かなくても決まるので入れない。 */
function fromDoubts(report: DoubtReport<RuleText>, records: TrialRecord[]): Weighed[] {
  const squeeze = (s: string) => s.replace(/\s+/g, "");
  return report.rules.filter((r) => r.doubt && !r.doubt.settled_by.length).sort((a, b) => a.rank - b.rank).slice(0, DOUBTS_SHOWN).map((r) => {
    const d = r.doubt!;
    const refs = records.flatMap((t) => {
      const met = t.trace.exposures.filter((e) => e.place.kind !== "observation" && squeeze(e.text).includes(squeeze(d.quote)));
      return met.length ? [{ trial: t.trial, steps: [...new Set(met.flatMap((e) => e.source.step ?? []))], facts: [...new Set(met.flatMap((e) => e.source.facts))], actor: met[0].actor }] : [];
    });
    return {
      issue: {
        kind: "doubt" as const, title: `「${d.quote.length > 24 ? `${d.quote.slice(0, 24)}…` : d.quote}」が、2 通りに読める`, actor: refs[0]?.actor ?? null, work: null,
        size: { of: "ways" as const, value: 2, unit: "ways" as const }, evidence: { type: "source" as const, doc: docOf(r.path), at: r.id, quote: d.quote }, asks: [{ to: records[0]?.who(d.ask_whom) ?? d.ask_whom, text: d.ask_what }],
        trials: refs.map((x) => x.trial), n: records.length, refs: refs.map(({ trial, steps, facts }) => ({ trial, steps, facts })),
      },
      loss: SLOW_REPLY_MIN * r.score,
    };
  });
}

// ---- 資料に書いてある困りごと ----

/** 動かして見つけた課題に、資料の同じ困りごとと、上に立っている推測を付ける。残りの困りごとは、資料だけの課題にする。 */
function withPaper(found: Weighed[], paper: PaperReport, records: TrialRecord[], doubts: Weighed[]): Weighed[] {
  const quotes = (ts: PaperTrouble[]) => ts.flatMap((t) => t.from.map(({ source, title, at, quote }) => ({ source, doc: title, at, quote })));
  const matched = (title: string | undefined) => paper.troubles.filter((t) => paper.matches?.some((m) => m.trouble === t.id && m.issue === title));
  const tag = (w: Weighed): Weighed => {
    const same = matched(w.issue.title), own = same.filter((t) => t.about === "own");
    const guesses = guessesUnder(w.issue, paper, records);
    const asks = guesses.filter((g, i) => guesses.findIndex((x) => x.ask === g.ask) === i).map((g) => ({ to: g.actor ?? w.issue.actor ?? w.issue.asks[0]?.to ?? records[0].people[0].id, text: g.ask }));
    return { ...w, issue: { ...w.issue, asks: [...asks, ...w.issue.asks], seen: own.length || (w.issue.evidence?.type === "source" && w.issue.trials.length) ? "both" : w.issue.trials.length ? "run" : "paper", ...(same.length ? { paper: quotes(same) } : {}), ...(guesses.length ? { guess: guesses.map(({ text, path }) => ({ text, path })) } : {}) } };
  };
  const titles = new Set([...found, ...doubts].map((w) => w.issue.title));
  const alone = paper.troubles.filter((t) => !paper.matches?.some((m) => m.trouble === t.id && m.issue && titles.has(m.issue))).map((t): Weighed => {
    const q = t.from[0], min = minutesLost(t.text, t.from.map((f) => f.quote).join("\n"));
    return {
      issue: {
        kind: min && !t.conflict ? "effort" : "gap", title: t.text, actor: null, work: null,
        size: min ? { of: "told", value: min, unit: "min" } : { of: "blocked", value: 0, unit: "trials" },
        evidence: { type: "source", doc: q.title, at: q.at, quote: q.quote }, asks: t.about === "other" ? [{ to: records[0].people[0].id, text: `「${t.text}」は、ここでも起きますか。` }] : [], trials: [], n: records.length, refs: [],
        seen: t.about === "other" ? "elsewhere" : "paper", paper: quotes([t]), ...(t.status === "guess" ? { guess: [{ text: "元の文だけからは言えない読み取り" }] } : {}),
      },
      loss: min ?? UNMEASURED.minor, rate: 1,
    };
  });
  // 大きさの分からない紙だけの物は、決まりの迷いと合わせて上位だけを表に出す
  const [measured, bare] = [alone.filter((w) => w.issue.size.of === "told"), [...doubts.map(tag), ...alone.filter((w) => w.issue.size.of !== "told")]];
  const shown = new Set(order(bare).slice(0, DOUBTS_SHOWN));
  const keep = new Set([...shown].map((w) => w.issue.title));
  return [...found.map(tag), ...measured, ...bare.map((w) => (keep.has(w.issue.title) || w.issue.seen === "both" ? w : { ...w, issue: { ...w.issue, folded: true as const } }))];
}

/** 課題の根拠が、推測で置いた物に触れているもの。連絡・書類は、挙げた手がそれを扱ったとき。人の仕事は、挙げた手の用件を、その人が自分から始めたとき（届いた連絡への返事は、仕事の書き方がどう効いたかを記録から言えないので、付けない）。 */
function guessesUnder(issue: Weighed["issue"], paper: PaperReport, records: TrialRecord[]): PaperReport["guesses"] {
  type F = { id?: string; step?: number | null; by?: string; mail_id?: string; path?: string; desc?: string };
  const near = records.flatMap((r) => {
    const ref = issue.refs.find((x) => x.trial === r.trial), facts = r.facts as F[];
    if (!ref) return [];
    const steps = citedSteps(r, ref.steps, ref.facts);
    const began = new Set(r.trace.segments.filter((s) => s.steps.some((x) => steps.includes(x))).map((s) => {
      const first = r.trace.cases.find((c) => c.key === s.case)?.messages[0];
      return first ? r.trace.productions.find((p) => p.id === first)?.actor : s.actor;
    }));
    return [{ facts, began, used: facts.filter((f) => (f.id && ref.facts.includes(f.id)) || (f.step && ref.steps.includes(f.step))) }];
  });
  return paper.guesses.filter((g) => near.some(({ facts, began, used }) => {
    if (g.actor) return began.has(g.actor);
    if (g.file) return used.some((f) => f.path?.endsWith(`/${g.file}`) || f.desc?.includes(`/${g.file}`));
    const mails = new Set(facts.filter((f) => f.by === `event:${g.event}`).map((f) => f.mail_id));
    return used.some((f) => (f.mail_id && mails.has(f.mail_id)) || [...mails].some((m) => f.desc === `read_mail ${m}`)) || Boolean(g.subject && issue.work?.includes(g.subject));
  }));
}

// ---- 組み立て ----

/** 同じ Scenario を流した回から、課題を拾う。 */
function eventsOf(records: TrialRecord[], run: RunJudgement): Weighed[] {
  const mine = (trial: number) => records.some((r) => r.trial === trial);
  const j = { ...run, clusters: run.clusters.filter((c) => c.members.some((m) => mine(m.trial))), burdens: run.burdens?.filter((b) => mine(b.trial)) };
  const byTrial = new Map(records.map((r) => [r.trial, r]));
  const refsOf = (c: Cluster) => c.members.flatMap((m) => {
    const f = j.trials.find((t) => t.trial === m.trial)?.findings[m.index];
    return f ? [{ trial: m.trial, steps: f.steps, facts: f.evidence.facts }] : [];
  });
  const artifact = (c: Cluster) => c.cause === "simulation_artifact";
  const ok = checker(records);
  const events = merge(
    gather(records.flatMap(findIn).filter(ok), records.length, (id) => records[0].name(id)),
    j.clusters.filter((c) => !artifact(c)).flatMap((c) => fromCluster(c, j, byTrial, ok) ?? []),
    j.clusters.filter(artifact).map(refsOf),
    byTrial,
  );
  // 規則か評価役が、同じ人の同じ量をもう挙げていれば（手間は、手の半分以上も重なれば）、新しい課題にせず説明だけ添える。その課題が挙げていない回の話は、根拠を見せられないので添えない
  const all = [...events];
  for (const w of (j.burdens ?? []).flatMap((b) => fromBurden(b, records, ok) ?? [])) {
    const { kind, actor, size, refs, title, note } = w.issue;
    const mine = marksOf(byTrial, refs);
    const at = events.findIndex(({ issue: x }) => x.kind === kind && x.actor === actor && x.size.of === size.of && (kind === "strain" || overlap(marksOf(byTrial, x.refs), mine) >= SAME_EVENT));
    if (at < 0) all.push(w);
    else if (!all[at].issue.note && all[at].issue.refs.some((r) => r.trial === note!.trial)) all[at] = { ...all[at], issue: { ...all[at].issue, note: { ...note!, text: `${title}。${note!.text}` } } };
  }
  return all;
}

/** 課題の仕事の元が件名の無い発言なら、話した人と相手。題は発言の書き出しなので、それだけでは誰の話か分からない。 */
function saidIn({ work, trials }: Pick<Issue, "work" | "trials">, records: TrialRecord[]): Pick<Issue, "said"> {
  for (const r of work ? records.filter((x) => trials.includes(x.trial)) : []) {
    const c = r.trace.cases.find((x) => caseTitle(r, x.key) === work!.replace(/ など \d+ 件$/, ""));
    const first = c && r.trace.productions.find((p) => p.id === c.messages[0]), from = first?.from ?? first?.actor;
    if (first?.place.kind === "voice" && !first.subject && from && first.to?.length) return { said: { from: r.who(from), to: first.to.map(r.who) } };
  }
  return {};
}

export function buildIssues(records: TrialRecord[], j: RunJudgement, doubts?: DoubtReport<RuleText>, paper?: PaperReport): IssueView {
  const all = [...new Set(records.map((r) => r.scenario))].flatMap((name) => eventsOf(records.filter((r) => r.scenario === name), j));
  const unsure = doubts ? fromDoubts(doubts, records) : [];
  return {
    issues: order(paper ? withPaper(all, paper, records, unsure) : [...all, ...unsure]).map(({ issue }, i) => ({ id: `i${i + 1}`, ...issue, ...saidIn(issue, records) })),
    rules: doubts ? rulesOf(doubts) : [],
    days: records.flatMap(daysOf),
  };
}

/** 課題の大きさを、人が読む 1 語にする。n は全部の回の数。 */
export function sizeText({ of, value, unit }: Issue["size"], n: number): string {
  if (unit === "trials") return value === n && n > 1 ? "毎回" : `${n} 回中 ${value} 回`;
  if (unit === "min") return length(value);
  if (unit === "min_per_day") return `1 日 ${length(value)}`;
  if (unit === "ways") return `${value} 通り`;
  if (unit === "times") return of === "due" ? `${value} つ` : `${value} 回`;
  return "";
}
