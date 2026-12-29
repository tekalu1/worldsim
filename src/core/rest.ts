// 休もうと思えば休めたか・手を止めずにいられたか・締め切りに余裕があったかを、1 人の 1 日の記録から決める。AI は使わない。
// AI の社員は自分から休まず、手を止めず、急ぐ順に並べ替えもしない。起きたことの長さではなく、休みを入れたら何が遅れたかで見る。
import type { dayAsRecorded, Work } from "./burden.ts";
import { BREAK_MIN } from "./trace-segments.ts";
import { SLOW_REPLY_MIN } from "./work-flow.ts";

const MIN = 60_000;
/** 続けて働く長さの線（分）。疲れの伸びが測られているのは、ここまで（burden.ts の continuous）。 */
const STRETCH_MIN = 120;
/** 締め切りに追われたと呼ぶ、使える時間を仕事が埋めた割合。 */
const PRESSED = 0.8;

type Day = ReturnType<typeof dayAsRecorded>;
export interface Period {
  from: number;
  to: number;
}

/** 1 回頼まれて、終えるまで。 */
interface Job extends Period {
  case: string;
  /** 頼まれた時刻と、かかった長さ。 */
  ready: number;
  ms: number;
  slots: Period[];
  due?: number;
  /** 頼まれてから終わるまでに、ほかの仕事をしていた長さ。 */
  idle: number;
}

function jobsOf(work: Work, slots: Day["slots"]): Job[] {
  const out: Job[] = [];
  for (const s of slots) {
    const old = out.findLast((x) => x.case === s.case);
    // 何も届かずに戻った分は、前の続き
    if (old && (s.ready === s.from || s.ready <= old.ready)) {
      old.slots.push(s);
      old.to = s.to;
      old.ms += s.to - s.from;
    } else out.push({ case: s.case, ready: s.ready, from: s.from, to: s.to, ms: s.to - s.from, slots: [s], due: work.cases.get(s.case)?.due, idle: 0 });
  }
  for (const x of out) x.idle = overlap(slots.filter((s) => s.case !== x.case), x.ready, x.to);
  return out;
}
const overlap = (xs: Period[], from: number, to: number) => xs.reduce((n, x) => n + Math.max(0, Math.min(x.to, to) - Math.max(x.from, from)), 0);

/** delay だけ後ろへずれると、締め切りに遅れるか。締め切りが無ければ、頼んだ人を、返事が遅いと呼ぶ長さまで待たせるか。 */
const late = (x: Job, delay: number) => (x.due === undefined ? x.idle + delay >= SLOW_REPLY_MIN * MIN : x.to + delay > x.due);

/** 休みを入れた時刻ごとに 1 回分ずつ後ろへずらし、手の空いた所で取り戻した後の、時刻 at でのずれ。 */
function shiftAt(slots: Period[], rests: number[], at: number): number {
  let shift = 0;
  for (const [i, s] of slots.entries()) {
    if (i) shift = Math.max(0, shift - (s.from - slots[i - 1].to));
    shift += rests.filter((t) => t > s.from && t <= s.to && t < at).length * BREAK_MIN * MIN;
    if (s.to >= at) break;
  }
  return shift;
}

/** 休めなかった間のうち、一番長いもの。cases は、休むと遅れる用件（長く待たせた順）。空なら、席を離れる仕事の途中で抜けられないだけ。away は、席を離れていた間。 */
export function noRest(work: Work, actor: string, { slots, moments }: Day, away: Period[]): (Period & { cases: string[] }) | null {
  const asked = new Set(work.arrivals.get(actor)?.map((m) => m.case));
  const jobs = jobsOf(work, slots).filter((x) => asked.has(x.case));
  const rests: number[] = [];
  /** 時刻 t に休むと遅れる仕事。先に済ませても休み 1 回分に満たない短い物は、済ませてから休める。 */
  const held = (t: number) => {
    let first = 0;
    const later = jobs.filter((x) => {
      const shift = x.to > t ? shiftAt(slots, [...rests, t], x.to) : 0;
      return shift > 0 && late(x, shift);
    });
    return later.map((x) => ({ x, left: overlap(x.slots, t, x.to) })).sort((a, b) => a.left - b.left)
      .filter(({ left }) => (first += left) >= BREAK_MIN * MIN).map(({ x }) => x);
  };
  const points = moments.map((m) => m.t + m.ms).filter((t) => !away.some((x) => x.from < t && t < x.to));
  const runs: Period[] = [];
  for (const { from, to } of slots) {
    const last = runs.at(-1);
    if (last && from - last.to < BREAK_MIN * MIN) last.to = to;
    else runs.push({ from, to });
  }
  const out: (Period & { cases: string[] })[] = [];
  for (const run of runs) {
    // 線を越える前の、一番遅い休める所で休む。無ければ、次に休める所まで休めない
    for (let from = run.from; run.to - from >= STRETCH_MIN * MIN; ) {
      const until = from + STRETCH_MIN * MIN;
      const inside = points.filter((t) => t > from && t < run.to);
      const free = inside.findLast((t) => t <= until && !held(t).length);
      const to = free ?? inside.find((t) => t > until && !held(t).length) ?? run.to;
      if (free === undefined) {
        const why = new Set(inside.filter((t) => t < to).flatMap(held));
        out.push({ from, to, cases: [...new Set([...why].sort((a, b) => b.idle - a.idle).map((x) => x.case))] });
      }
      rests.push(to);
      from = to;
    }
  }
  return out.sort((a, b) => b.to - b.from - (a.to - a.from))[0] ?? null;
}

/** 手を止めるしかなかった割り込み。声をかけられたか、今の仕事が終わるまで置くと遅れる物だけ。返事も作る物も無い知らせは、置いておける。 */
export function forcedStops(work: Work, { slots, interruptions }: Day, called: (at: number) => boolean): Day["interruptions"] {
  const jobs = jobsOf(work, slots);
  return interruptions.filter(({ at, by }) => {
    const { to } = slots.find((s) => s.from < at && at < s.to)!;
    return called(at) || by.some((k) => {
      const job = work.outputs.has(k) && jobs.find((x) => x.case === k && x.to > at);
      return job && late({ ...job, idle: to - at, to: to + job.ms }, 0);
    });
  });
}

/** 締め切りのある 2 つ以上の仕事が、頼まれてから締め切りまでの時間を埋める所。どの順に片付けても変わらない量で見る。 */
export function tightDues(work: Work, { slots }: Day): (Period & { cases: string[]; dues: number[] }) | null {
  const jobs = jobsOf(work, slots).filter((x) => x.due !== undefined && x.due > x.ready);
  const found = jobs.flatMap(({ ready: from }) => jobs.flatMap(({ due }) => {
    const to = due!;
    const mine = jobs.filter((x) => x.ready >= from && x.due! <= to);
    const cases = [...new Set(mine.map((x) => x.case))];
    if (cases.length < 2 || mine.reduce((n, x) => n + x.ms, 0) < PRESSED * (to - from)) return [];
    return [{ from, to, cases, dues: [...new Set(mine.map((x) => x.due!))].sort((a, b) => a - b) }];
  }));
  return found.sort((a, b) => b.cases.length - a.cases.length || a.from - b.from)[0] ?? null;
}
