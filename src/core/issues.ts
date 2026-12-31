// 画面と書き出しに出す課題を、記録・評価役のまとまり・決まりの迷いから組み立てる。新しい AI の呼び出しはしない。
// 時刻は仮想ミリ秒、長さは分。
import { dayAsRecorded } from "./burden.ts";
import type { DoubtReport } from "./doubts.ts";
import { checker, length, titleOf } from "./issue-check.ts";
import { casesByTime, caseTitle, citedCases, citedSteps, copiedDocs, daysOf, docsOf, gauge, groupsOf, lostIn, measure, messageOf, middle, most, pictureOf, placesIn, quotedIn, recount, repeats, talkOf, took, topOf, typedIn, WORTH_MIN, type FoundGroup, type TrialRecord } from "./issue-finds.ts";
import { ruleIssue, type Cluster, type Finding, type RuleIssue, type RunJudgement } from "./judge.ts";
import { minutesLost, type PaperReport, type PaperTrouble } from "./intake.ts";
import { staffOf, withNames } from "./names.ts";
import type { RuleText } from "./rules-text.ts";
import { wordsAt } from "./shows.ts";
import { SLOW_REPLY_MIN } from "./work-flow.ts";
import { minutesOf, onlySpots, settled, type Part, type Wrote } from "./written-lines.ts";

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
  /** 書いた物の手間なのに、書いた時間を言わなかった。 */
  untold?: boolean;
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

/** 記録から拾った出来事を課題の形にする。起きた回と題は、まとまりと同じ見直しの結果。大きさと根拠は、起きた回の記録で数えたもの。見直しの無い前の判定では、規則が拾った回だけを数える。 */
function fromRules(groups: FoundGroup[], records: TrialRecord[], ok: ReturnType<typeof checker>, rules: RuleIssue[] = []): Weighed[] {
  const all = groups.flatMap((g): (Weighed & { says: string })[] => {
    const { found, more } = g, own = ruleIssue(g, records);
    const said = rules.find((x) => x.key === g.key && records.some((r) => r.trial === x.trial));
    const check = (trial: number) => said?.rechecks?.find((x) => x.trial === trial);
    const { kind, actor, claim: { says } } = found[0];
    const places = found.flatMap((f) => records.filter((r) => r.trial === f.trial).flatMap((r) => placesIn(r, f)));
    const each = records.flatMap((r) => {
      const mine = [...found, ...more].filter((f) => f.trial === r.trial), c = check(r.trial);
      if (c ? !(c.result === "occurred" || (mine.length && c.result !== "not_occurred")) : !mine.length) return [];
      const again = c && recount(r, found[0], c.facts, places);
      const fresh = again && ok(again), counted = fresh ? [again] : mine;
      if (counted.length) return [{ r, trial: r.trial, counted, steps: [...new Set(counted.flatMap((f) => f.steps))], facts: !fresh && c?.result === "occurred" ? c.facts : [], size: undefined }];
      // 規則が拾わなかった回の手は、題が言う物を書いた手。それが無ければ、見直しが挙げた手のうち、その人のもの
      const { size, steps: wrote } = writtenSize(r, says, said?.wrote), cited = citedSteps(r, [], c!.facts);
      const steps = wrote.length ? wrote : r.steps.filter((s) => s.actor === actor && cited.includes(s.step)).map((s) => s.step);
      return ok({ trial: r.trial, actor, steps, facts: c!.facts }) && steps.length ? [{ r, trial: r.trial, counted, steps, facts: c!.facts, size: size ?? gauge(r, actor, found[0].size.of, c!.facts) }] : [];
    });
    const trials = each.map((x) => x.trial), n = records.length - records.filter((r) => !trials.includes(r.trial) && ["not_reached", "unknown"].includes(check(r.trial)?.result ?? "")).length;
    const top = topOf(each.flatMap((x) => x.counted)).filter((f) => said || found.some((x) => x.trial === f.trial));
    // 1 日の疲れは、その回の並び方の偶然でも出る。半分より多くの回で起きたものだけを言う
    if (!top.length || (kind === "strain" && trials.length * 2 <= n)) return [];
    // 大きさは、起きた回の全部の真ん中。根拠は、その大きさに一番近い、規則が拾った回のもの
    const sizes = [...top, ...each.flatMap((x) => x.size ?? [])].filter((x) => x.size.of === top[0].size.of);
    const { size, counted } = middle(sizes.length < each.length ? top : sizes);
    const { trial: from, evidence, asks, ...shown } = top.reduce((a, b) => (Math.abs(b.size.value - size.value) < Math.abs(a.size.value - size.value) ? b : a));
    // 題は、どの回でも本当になる言い方にする。見直しで言い直した題は、そのまま使う
    const title = said && said.title !== own.title ? said.title : titleOf(topOf(each.flatMap((x) => x.counted)).map((f) => f.claim), actor, records[0].name);
    const refs = each.map(({ trial, counted, steps, facts }) => ({ trial, steps, facts: [...new Set([...counted.flatMap((f) => f.facts), ...facts])] }));
    // 書いた物の課題の用件は、起きた回の全部で書いた物のもの。見せる回のものを先に
    const works = says === "copied" || says === "scratch" || says === "redone" ? [...each].sort((a, b) => +(b.trial === from) - +(a.trial === from)).flatMap((x) => citedCases(x.r, x.steps, []).map((key) => ({ r: x.r, key }))) : [];
    const work = works.length ? workNames(works) : shown.work;
    return [{ says, issue: { kind, title, actor, work, size: size.of === "blocked" ? { ...size, value: trials.length } : size, ...(counted ? { counted } : {}), evidence, asks: said?.asks ?? asks, trials, n, refs }, loss: median((sizes.length < each.length ? top : sizes).map((f) => f.loss)) }];
  });
  // 回によって書き方が違い、別々に拾った同じことは、見直した後に同じ手を指す。起きた回の多い方だけを残す
  const byTrial = new Map(records.map((r) => [r.trial, r])), marks = all.map((w) => marksOf(byTrial, w.issue.refs));
  const before = (a: number, b: number) => all[b].issue.trials.length - all[a].issue.trials.length || all[b].loss - all[a].loss || a - b;
  return all.filter((w, i) => !rules.length || !all.some((x, k) => k !== i && x.says === w.says && x.issue.actor === w.issue.actor && overlap(marks[k], marks[i]) >= SAME_EVENT && before(k, i) < 0)).map(({ issue, loss }) => ({ issue, loss }));
}

/** 規則が拾わなかった回で、題が言う物を書いた分と、その手。規則と同じく、どうしても要る 1 つ（はじめから書いたなら初めの物、写したなら一番長い物）を除く。 */
function writtenSize(r: TrialRecord, says: string, wrote?: Wrote[]): { size?: Pick<Weighed["issue"], "size" | "counted"> & { loss: number }; steps: number[] } {
  const of = says === "copied" ? "copy" : "type", spots = wrote?.find((x) => x.trial === r.trial)?.spots, parts = spots ? minutesOf(r, spots) ?? [] : [];
  if (!parts.length) return { steps: [] };
  const min = parts.map((x) => x[of]), spare = says === "copied" ? Math.max(...min) : says === "scratch" ? min[0] : 0;
  const sum = (xs: number[]) => xs.reduce((n, x) => n + x, 0);
  return { ...(settled(sum(min), sum(parts.map((x) => x.more[of]))) ? { size: took(of, sum(min) - spare) } : {}), steps: stepsOf(parts) };
}

/** 題が言う所のある物。読み方で分かれる所しか無ければ、それがある物。 */
const meant = (parts: Part[]) => (parts.some((x) => x.type) ? parts.filter((x) => x.type) : parts);
const stepsOf = (parts: Part[]) => meant(parts).flatMap((x) => x.w.steps);

/** 失った時間を記録で測れない課題を並べる値（分）。先へ進めない・人の手を借りる・間違いや抜けが直されないまま終わるのは、課題と呼ぶ手間の下限と同じ重さとし、途中で直したものと小さな引っかかりは、測れた時間より上に来ないようにする。 */
const UNMEASURED: Record<Finding["effect"], number> = { goal_not_reached: WORTH_MIN, needed_help: WORTH_MIN, left_wrong: WORTH_MIN, detour: 1, minor: 1, screen_only: 1 };

/** 仕事の欄。いくつもの用件にまたがれば、初めの用件と、全部の数。 */
function workNames(works: { r: TrialRecord; key: string }[]): string | null {
  const all = new Map(works.map(({ r, key }) => [key, caseTitle(r, key)]));
  const first = works[0] && all.get(works[0].key);
  return first && all.size > 1 ? `${first} など ${all.size} 件` : first ?? null;
}

/** まとまりの大きさと、並べる値。失った時間を社員 1 人ずつ、起きた回（happened）の全部で測り、一番長く失った 1 人（loser）の分を言う。測れなければ時間を言わずに、起きた回の数か、見ていないことを言う。members は、評価役が挙げた回。 */
function weigh(kind: IssueKind, members: { f: Finding }[], happened: { trial: number; f: Finding }[], records: Map<number, TrialRecord>, wrote?: Wrote[]): { size: Size; loss: number; loser?: string } {
  const staff = [...new Set(happened.flatMap(({ trial }) => [...staffOf(records.get(trial)!.trace.people)]))];
  const most = staff.flatMap((loser) => {
    const [lost, more] = [false, true].map((more) => happened.map(({ trial, f }) => lostIn(records.get(trial)!, f, loser, wrote && onlySpots(records.get(trial)!, wrote.find((x) => x.trial === trial)?.spots ?? [], more))));
    return (["wait", "type", "copy", "find"] as const).map((of) => ({ ...took(of, median(lost.map((x) => x[of]))), loser, sure: settled(...([lost, more].map((xs) => median(xs.map((x) => x[of]))) as [number, number])) }));
  }).reduce((a, b) => (b.loss > a.loss ? b : a));
  const loss = members.reduce((n, { f }) => n + UNMEASURED[f.effect], 0) / members.length; // 先へ進めなかった回・間違いが残った回の割合だけ重くする
  // 題が言う所が読み方で分かれるなら、分は言わない。並べるのは、確かな所の分で
  if (most.loss >= loss) return most.sure ? most : { ...most, size: { of: "blocked", value: happened.length, unit: "trials" } };
  // 起きた回の全部で、開かれないまま終わった連絡があるときだけ
  const unseen = kind === "gap" && happened.every(({ trial, f }) => citedMessages(records.get(trial)!, f).some((m) => m.seen === null));
  return { size: unseen ? { of: "unseen", value: 1, unit: null } : { of: "blocked", value: happened.length, unit: "trials" }, loss };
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
  const staff = staffOf(record.trace.people), did = record.steps.filter((s) => f.steps.includes(s.step)).map((s) => s.actor);
  const actor = f.actor && staff.has(f.actor) ? f.actor : most(did.filter((x) => staff.has(x))) ?? most(did) ?? null;
  // 最初の一覧に無く、見直して見つかった回。別の人の話なら、同じ課題には数えない。画面の課題は、だれが見ても同じ画面の話
  const whose = c.cause === "work_process" ? actor : null;
  const later = (c.rechecks ?? []).filter((x) => x.result === "occurred" && !members.some((m) => m.trial === x.trial) && ok({ trial: x.trial, actor: whose, steps: [], facts: x.facts }));
  // 起きた回の全部。回数・大きさ・仕事の欄・根拠は、どれもここから出す。見直しで見つかった回の手は、見直しが挙げた事実の手
  const happened = [...members, ...later.map((x) => ({ trial: x.trial, f: { ...f, observed: x.reason, steps: citedSteps(records.get(x.trial)!, [], x.facts), evidence: { facts: x.facts, screenshots: [] } } as Finding }))];
  const refs = happened.map((m) => ({ trial: m.trial, steps: m.f.steps, facts: m.f.evidence.facts })).sort((a, b) => a.trial - b.trial);
  // 手間と呼ぶのは、回り道をしたか、同じことの繰り返しが記録にあるときだけ。書き落としや計算の間違いは、やり直しの種類でも手間ではない
  const again = members.some((m) => m.f.effect === "detour" || repeats(records.get(m.trial)!, m.f.steps, m.f.evidence.facts));
  const work = members.map((m) => m.f.work_process_kind).find(Boolean);
  const kind: IssueKind = c.cause !== "work_process" ? "app" : work === "duplicate_or_rework" && again ? "effort" : "gap";
  const { size, loss, loser } = weigh(kind, members, happened, records, c.wrote);
  const own = most(citedCases(record, f.steps, f.evidence.facts));
  const works = own ? [{ r: record, key: own }, ...happened.flatMap(({ trial, f }) => citedCases(records.get(trial)!, f.steps, f.evidence.facts).map((key) => ({ r: records.get(trial)!, key })))] : [];
  const evidence = evidenceOf(kind, happened.map((m) => ({ f: m.f, r: records.get(m.trial)! })));
  const text = (s: string) => withNames(record.people, s);
  return {
    issue: {
      kind, title: text(c.title), actor: loser ?? actor, work: workNames(works),
      size, evidence, asks: (c.asks ?? f.asks ?? []).map((a) => ({ to: record.who(a.to), text: text(a.text) })),
      trials: refs.map((x) => x.trial), n: c.n, refs, cluster: c.id,
    },
    loss,
  };
}

/** AI が 1 日を見て挙げた負担を課題の形にする。大きさは、挙げた仕事の間に記録で測った量。起きた回は、まとまりと同じ見直しの結果。見直しの無い前の判定では、同じ用件で同じ量が半分以上出ている回を数える。 */
function fromBurden(b: NonNullable<RunJudgement["burdens"]>[number], records: TrialRecord[], ok: ReturnType<typeof checker>): Weighed | undefined {
  const found = records.find((r) => r.trial === b.trial);
  const check = (r: TrialRecord) => b.rechecks?.find((x) => x.trial === r.trial);
  const happened = b.rechecks && records.filter((r) => check(r)?.result === "occurred");
  const worked = (r: TrialRecord) => r.work?.days.some((d) => d.actor === b.actor) && dayAsRecorded(r.work, b.actor).slots.length > 0;
  if (!found?.work) return undefined;
  const keys = [...new Set(b.spans.map((s) => s.case))];
  // ほかの回でも、挙がった仕事と同じ所を見る。用件の仕事の半分より少ない所だけが挙がっていれば、用件の初めの仕事か、後で戻ってした仕事かを合わせる
  const alike = (r: TrialRecord) => keys.flatMap((key) => {
    const of = (x: TrialRecord) => dayAsRecorded(x.work!, b.actor).slots.filter((s) => s.case === key), long = (xs: { from: number; to: number }[]) => xs.reduce((n, s) => n + s.to - s.from, 0);
    const [all, mine] = [of(found), of(r)], picked = all.map((s) => b.spans.some((x) => x.case === key && x.from < s.to && s.from < x.to));
    if (long(all.filter((_, i) => picked[i])) * 2 >= long(all)) return mine;
    return mine.filter((_, i) => (i ? picked.slice(1).includes(true) : picked[0]));
  });
  const seen = (r: TrialRecord) => {
    const spans = r === found ? b.spans : worked(r) ? alike(r) : [];
    const parts = b.wrote && (minutesOf(r, b.wrote.find((x) => x.trial === r.trial)?.spots ?? []) ?? []);
    const { size, counted = undefined, loss } = parts ? writtenIn(parts, b.count === "copy" ? "copy" : "type") : spans.length ? measure(r, b.actor, spans, b.count) : { loss: 0 };
    const steps = parts?.length ? stepsOf(parts) : r.steps.filter((s) => s.actor === b.actor && s.pace && spans.some((x) => s.t > x.from && (s.began ?? s.t) < x.to)).map((s) => s.step);
    return { r, size, counted, loss, steps, parts, amount: size?.value ?? loss };
  };
  // 記録から拾った課題と同じく、大きさと根拠は、起きた回のうち大きさが真ん中の回のもの。同じ大きさなら、挙がった回
  const days = (happened ?? [found]).filter(worked).map(seen), size = (x?: { size?: Size }) => x?.size?.value ?? 0, mid = median(days.map(size));
  const own = days.find((x) => x.r === found && size(x) === mid) ?? days.find((x) => size(x) === mid);
  const shown = own?.r;
  if (!own || !shown?.work) return undefined;
  // 題が言う所が読み方で分かれ、入れるかどうかで分が変わるなら、分は言わない。並べるのは、確かな所の分で
  const [sure, more] = [days.map((x) => x.parts ?? []), days.map((x) => (x.parts ?? []).map((p) => p.more))].map((each) => median(each.map((x) => writtenIn(x, b.count === "copy" ? "copy" : "type").loss)));
  const told = settled(sure, more) ? own.size : undefined;
  const refs = (happened ?? records).map((r) => ({ ...(days.find((x) => x.r === r) ?? seen(r)), facts: check(r)?.facts ?? [] }))
    .filter((x) => (happened || x.r === shown || (own.amount > 0 && x.amount * 2 >= own.amount)) && ok({ trial: x.r.trial, actor: b.actor, steps: x.steps, facts: x.facts, ...(x.r === found ? { said: b.text } : {}) }))
    .map((x) => ({ trial: x.r.trial, steps: x.steps, facts: x.facts }));
  const n = records.length - (b.rechecks?.filter((x) => x.result === "not_reached" || x.result === "unknown").length ?? 0);
  // 1 日の疲れは、その回の並び方の偶然でも出る。記録から拾うときと同じく、半分より多くの回で起きたものだけを言う
  if (!refs.some((x) => x.trial === shown.trial) || (b.kind === "strain" && refs.length * 2 <= n)) return undefined;
  const text = (s: string) => withNames(shown.people, s);
  const { slots } = dayAsRecorded(shown.work, b.actor);
  const spans = shown === found ? b.spans : alike(shown);
  // 仕事は、挙がった回で挙がった仕事のうち、この回でもしたもの
  const picked = casesByTime(found, b.actor, b.spans), spent = casesByTime(shown, b.actor, spans).filter((key) => picked.includes(key)).map((key) => ({ r: shown, key }));
  // 題が言う物を書いた時間なら、その物の用件。見せる回のものを先に、起きた回の全部を合わせる
  const wrote = [own, ...days.filter((x) => x !== own)].flatMap((x) => [...meant(x.parts ?? [])].sort((p, q) => q.type - p.type).flatMap(({ w }) => (w.case === null ? [] : [{ r: x.r, key: w.case }])));
  const span = { from: Math.min(...(spans.length ? spans : slots).map((s) => s.from)), to: Math.max(...(spans.length ? spans : slots).map((s) => s.to)) };
  // 見直しで記録から写した文があれば、それを使う。無ければ、負担の元として挙がった引用を、その人が開いた物の中から探す
  const quoted = [check(shown)?.shows ?? [], b.quotes.map((quote) => ({ fact: "", quote }))].map((shows) => quotedIn(shown, shows).found);
  const lines = b.kind !== "effort" ? [] : quoted.find((q) => q.length) ?? [];
  // 席を離れてした仕事は書類ではないので、時刻の順に見せる
  const share = told?.of === "type" && !own.parts?.some((x) => !x.whole) ? typedIn(shown, b.actor, own.steps) : undefined;
  const met = lines.filter((q) => q.made?.actor === b.actor || q.deed || shown.trace.exposures.some((e) => e.actor === b.actor && e.place.object === q.place.object));
  // 写す手間の元は、引用ではなく、書く前に開いて中身を写した物を記録から出す
  const docs = b.kind === "effort" && own.size?.of === "copy" ? copiedDocs(shown, b.actor, own.steps, share)
    : !met.length ? null : pictureOf(shown, met, b.actor, share, own.steps);
  return {
    issue: {
      kind: b.kind, title: text(b.title), ...(refs.some((x) => x.trial === found.trial) ? { note: { trial: found.trial, text: withNames(found.people, b.text) } } : {}), actor: b.actor,
      work: workNames(wrote.length ? wrote : spent),
      size: told ?? { of: "blocked", value: refs.length, unit: "trials" }, ...(own.counted ? { counted: own.counted } : {}),
      evidence: docs ?? { type: "day", trial: shown.trial, actor: b.actor, from: slots[0].from, to: slots.at(-1)!.to, span },
      asks: [{ to: b.actor, text: text(b.ask) }], trials: refs.map((x) => x.trial), n, refs,
    },
    // 題が言う所を決められず、時間を言わない課題は、ほかの測れない課題と同じ重さにする
    loss: own.parts && !own.size ? UNMEASURED.minor : own.loss, untold: Boolean(own.parts && !told),
  };
}
const writtenIn = (parts: { type: number; copy: number }[], of: "type" | "copy"): { size?: Size; counted?: undefined; loss: number } => {
  const min = parts.reduce((n, x) => n + x[of], 0);
  return Math.round(min) ? took(of, min) : { loss: 0 };
};

/** 挙げられた手と事実にある連絡。 */
const citedMessages = (r: TrialRecord, f: Finding) => r.trace.productions
  .filter((p) => p.status === "committed" && p.to?.length && (p.source.facts.some((id) => f.evidence.facts.includes(id)) || f.steps.includes(p.source.step!)))
  .map((p) => messageOf(r, p));

/** 根拠は、題を示す引用が記録と一番よく合った回から取る。どの回の引用も使えなければ、初めの回で挙げられた物の名前だけを見せる。アプリのつまずきは、画面を見せる。 */
function evidenceOf(kind: IssueKind, members: { f: Finding; r: TrialRecord }[]): Evidence | null {
  if (kind !== "app") {
    const [best] = members.map(({ f, r }) => ({ r, ...quotedIn(r, f.evidence.shows ?? []), f })).filter((x) => x.found.length).sort((a, b) => a.missed - b.missed);
    if (best) return talkOf(best.r, best.found) ?? pictureOf(best.r, best.found, best.f.actor, undefined, best.f.steps);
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
    const same = [...left].filter((w) => w.issue.kind === c.issue.kind).map((w) => ({ w, v: overlap(marks.get(w)!, mine) })).filter((x) => x.v >= SAME_EVENT).sort((a, b) => b.w.loss - a.w.loss || b.v - a.v).map((x) => x.w); // いくつもに重なれば、一番多く失った方を出す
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
    fromRules(groupsOf(records, ok), records, ok, run.recorded),
    j.clusters.filter((c) => !artifact(c)).flatMap((c) => fromCluster(c, j, byTrial, ok) ?? []),
    j.clusters.filter(artifact).map(refsOf),
    byTrial,
  );
  // 規則か評価役が、同じ人の同じ量をもう挙げていれば（手間は、手の半分以上も重なれば）、新しい課題にせず説明だけ添える。その課題が挙げていない回の話は、根拠を見せられないので添えない。書いた時間を言わない手間は、同じ量とは決められないので、まとめない
  const all = [...events];
  for (const w of (j.burdens ?? []).flatMap((b) => fromBurden(b, records, ok) ?? [])) {
    const { kind, actor, size, refs, title, note } = w.issue;
    const mine = marksOf(byTrial, refs);
    const at = w.untold ? -1 : events.findIndex(({ issue: x }) => x.kind === kind && x.actor === actor && x.size.of === size.of && (kind === "strain" || overlap(marksOf(byTrial, x.refs), mine) >= SAME_EVENT));
    if (at < 0) all.push(w);
    else if (note && !all[at].issue.note && all[at].issue.refs.some((r) => r.trial === note.trial)) all[at] = { ...all[at], issue: { ...all[at].issue, note: { ...note, text: `${title}。${note.text}` } } };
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
