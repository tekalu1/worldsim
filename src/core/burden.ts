// 手間と疲れ。試行の記録から、用件ごとの量と 1 日の時間の線を組み立てて数える。AI は使わない（2 つの職場を比べるのは burden-compare.ts）。
// - 手間: 手の時間（pace.ts）と、画面の外の仕事（work_time）を、用件ごとに足す
// - 疲れ: 続けて働いた長さ・遅い時刻・長い 1 日・割り込み・締め切りで、同じ 1 分の負担がどれだけ増えるか
import type { Action } from "./actions.ts";
import { describeAction } from "./actor.ts";
import { readBlob, type ActorStepRecord } from "./records.ts";
import { addPace, noPace, paceMs, type Pace } from "./pace.ts";
import { parseClock, type Scenario, type World } from "./schema.ts";
import { readJson, readJsonl, type RecordStore } from "./store.ts";
import { buildWorkTrace, type Span } from "./trace.ts";
import { recordsOf } from "./trace-input.ts";
import { BREAK_MIN } from "./trace-segments.ts";

const MIN = 60_000;

interface Coefficient {
  /** 増える割合、または分。 */
  value: number;
  range: [number, number];
  source: string;
  /** 測られていない置き方。出どころの測定を、ここでの使い方に当てはめるために決めたもの。 */
  assumed?: string;
}

/** 疲れで増える負担。測った物差し（時間・事故の率・自己評価）が違うので、掛け合わせた値は順番を言うためだけに使う。 */
export const STRAIN = {
  /** 20 分から 120 分まで続けて打ったときの、時間の延び。その先は測られていないので、120 分の値で止める。 */
  continuous: { value: 0.0895, range: [0.0714, 0.1076], source: "https://www.frontiersin.org/journals/psychology/articles/10.3389/fpsyg.2018.01113/full" },
  /** 10 分以上の休みで、続けて働いた長さがどれだけ戻るか。 */
  recovery: { value: 1, range: [0.5, 1], source: "https://www.jstage.jst.go.jp/article/indhealth/43/1/43_1_20/_article/-char/en", assumed: "事故の率は、10〜45 分の休みの後の 2 時間でも、また同じ上がり方をくり返す。疲れも全部戻るかは測られていないので、半分までを幅に入れる" },
  /** 朝の勤務に比べた、午後と夜の勤務の事故の率。 */
  late: { value: 0.18, range: [0.18, 0.3], source: "https://www.jstage.jst.go.jp/article/indhealth/43/1/43_1_20/_article/-char/en", assumed: "18 時からに当てはめる" },
  /** 1 日 12 時間を超えたときの、事故などの率。 */
  long_day: { value: 0.24, range: [0.11, 0.4], source: "https://pubmed.ncbi.nlm.nih.gov/33835186/", assumed: "9 時間から 12 時間まで、まっすぐ増えるとみなす" },
  /** 割り込まれながら働いたときの、頭の負担の自己評価（10.02 → 11.50）。幅は、論文の F(1,46)=7.38 から出した 95% の区間。 */
  interruption: { value: 0.148, range: [0.038, 0.257], source: "https://www.ics.uci.edu/~gmark/chi08-mark.pdf" },
  /** 割り込み 1 回が効く長さ（分）。測定では 2 分ごとに割り込み、20 分ほどの作業の全体を評価した。 */
  interruption_min: { value: 2, range: [2, 20], source: "https://www.ics.uci.edu/~gmark/chi08-mark.pdf", assumed: "1 回ごとの効く長さは測られていない" },
  /** 時間の制限がある作業の、負担の自己評価（6 項目の平均。37 → 49）。幅は、論文の F(1,15)=18.53 から出した 95% の区間。 */
  deadline: { value: 0.324, range: [0.164, 0.485], source: "https://www.interruptions.net/literature/Hertzum-IJHCI13.pdf", assumed: "締め切りまでの時間を仕事が埋める割合に比例するとみなす" },
} satisfies Record<string, Coefficient>;

const LATE_FROM = parseClock("18:00");
const EARLY_UNTIL = parseClock("06:00");
export type Factor = "continuous" | "late" | "long_day" | "interruption" | "deadline";
export const FACTORS: Factor[] = ["continuous", "late", "long_day", "interruption", "deadline"];

export const median = (xs: number[]) => {
  const s = [...xs].sort((x, y) => x - y);
  return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : 0;
};
const sumPace = (vs: Visit[]) => vs.map((v) => v.pace).reduce(addPace, noPace());

// ---- 仕事の軌跡（trace.ts）から、用件と 1 日へ ----

export interface Case {
  title: string;
  /** 締め切り（仮想時刻）。書かれていなければ無い。 */
  due?: number;
}

export interface Visit extends Span {
  case: string;
}

interface Day {
  actor: string;
  visits: Visit[];
}

export interface Work {
  world: World;
  /** 台本どおりに届く連絡と出来事。 */
  events: Scenario["events"];
  /** 対象のアプリと、その版。 */
  apps: unknown;
  days: Day[];
  /** 人ごとの、中身を開いた・入れた・送った手（時刻・用件と、何をしたか）。 */
  hands: Map<string, { t: number; case: string; text: string }[]>;
  /** 人ごとの、届いた連絡（時刻と用件。届いた順。手を付けたかは問わない）。 */
  arrivals: Map<string, { t: number; case: string }[]>;
  cases: Map<string, Case>;
  /** 開いた資料。path → 渡されたままの中身。 */
  materials: Map<string, string>;
  /** フォルダーの一覧で見えた物。場所と、一覧の文。 */
  listings: { dir: string; text: string }[];
  /** 書いた物か送った物のある用件。 */
  outputs: Set<string>;
  /** 人と用件ごとの、待った長さ。 */
  waits: Map<string, number>;
}

/** 「15:00 までに」「正午まで」「by 3 pm」。日付や曜日が付くものは、その日の締め切りではないので取らない。時間の範囲の終わりも取らない。 */
export function dueOf(text: string, after: number): number | undefined {
  const day = Math.floor(after / 86_400_000) * 86_400_000;
  const found: number[] = [];
  const add = (h: number, m: number, at: number) => {
    const before = text.slice(Math.max(0, at - 14), at);
    if (/(\d\s*[日/]|[月火水木金土日]曜|明日|翌日|来週|tomorrow|monday|tuesday|wednesday|thursday|friday)[^。\n]{0,8}$/i.test(before) && !/(今日|本日|today)[^。\n]{0,8}$/i.test(before)) return;
    if (/(?:から|[~〜～-])\s*(?:午前|午後)?\s*$/.test(before)) return; // 「9 時から 17 時まで」は、時間の範囲
    const t = day + (h * 60 + m) * MIN;
    if (h < 24 && t > after) found.push(t);
  };
  for (const m of text.matchAll(/(午前|午後)?\s*(\d{1,2})\s*(?:[:：]\s*(\d{2})|時\s*(?:(\d{1,2})\s*分|(半))?)\s*(?:まで|必着|締め?切)/g)) add(Number(m[2]) + (m[1] === "午後" && Number(m[2]) < 12 ? 12 : 0), Number(m[3] ?? m[4] ?? (m[5] ? 30 : 0)), m.index);
  for (const m of text.matchAll(/(?:締め?切り?|期限)[^\d\n。]{0,10}(\d{1,2})\s*(?:[:：]\s*(\d{2})|時\s*(半)?)/g)) add(Number(m[1]), Number(m[2] ?? (m[3] ? 30 : 0)), m.index);
  for (const m of text.matchAll(/正午(?:まで|必着)/g)) add(12, 0, m.index);
  for (const m of text.matchAll(/\b(?:by|before|due(?: at)?)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/gi)) if (m[2] || m[3]) add(Number(m[1]) + (m[3]?.toLowerCase() === "pm" && Number(m[1]) < 12 ? 12 : 0), Number(m[2] ?? 0), m.index);
  return found.length ? Math.min(...found) : undefined;
}

/** 1 手の時間が残っている試行だけを読む。 */
export const hasPace = (store: RecordStore) => store.readText("resolved_world.json") !== undefined && readJsonl<ActorStepRecord>(store, "actors.jsonl").some((s) => s.pace);

/** 仕事の軌跡の用件ごとの集まりを、人ごとの 1 日に並べ、両側を比べるための材料を添える。 */
/** 何を開き、何を入れ、何を送ったかが分かる手。画面を見直す・押す・待つだけの手は、並べても何をしたかが分からない。 */
const HANDS = new Set<Action["type"]>(["goto", "fill", "select", "pick_files", "read_file", "write_file", "copy_file", "move_file", "read_mail", "send_mail", "say", "note", "gui_open", "gui_type", "app"]);

export function readWork(store: RecordStore, input = recordsOf(store), trace = buildWorkTrace(input)): Work {
  const { world } = readJson<{ world: World }>(store, "resolved_world.json")!;
  const scenario = readJson<Scenario>(store, "scenario.json");
  const meta = readJson<{ app_commit?: unknown }>(store, "run_meta.json");
  const { services } = world.infrastructure;
  const work: Work = {
    world, events: scenario?.events ?? [], apps: { services, commit: meta?.app_commit ?? null },
    days: world.actors.map((a) => ({ actor: a.id, visits: [] })), hands: new Map(world.actors.map((a) => [a.id, []])), arrivals: new Map(world.actors.map((a) => [a.id, []])),
    cases: new Map(), materials: new Map(), listings: [], outputs: new Set(), waits: new Map(),
  };
  const byId = new Map(trace.productions.map((p) => [p.id, p]));
  for (const { key, title, messages } of trace.cases) {
    const all = messages.map((id) => byId.get(id)!);
    // 社員が外へ返した文は、だれの締め切りにもならない
    const due = all.filter((m) => m.source.step === undefined || m.to!.some((id) => work.arrivals.has(id))).reduce<number | undefined>((old, m) => dueOf(`${m.subject ?? ""}\n${m.text}`, m.t) ?? old, undefined);
    work.cases.set(key, { title, due });
    for (const m of all) for (const id of m.to!) work.arrivals.get(id)?.push({ t: m.t, case: key });
  }
  for (const xs of work.arrivals.values()) xs.sort((x, y) => x.t - y.t);
  const changed = new Map<string, number>(); // 仕事の中で書かれた物は、渡された資料ではない
  for (const p of trace.productions) if (p.actor && p.place.kind === "file" && !changed.has(p.place.object)) changed.set(p.place.object, p.t);
  const steps = new Map(input.steps.map((s) => [s.step, s]));
  for (const seg of trace.segments) {
    const key = seg.case ?? `own:${seg.actor}`;
    if (!work.cases.has(key)) work.cases.set(key, { title: "自分で始めた仕事" });
    work.days.find((d) => d.actor === seg.actor)!.visits.push(...seg.spans.map((v) => ({ ...v, case: key })));
    work.waits.set(pairKey(seg.actor, key), seg.demand.wait);
    for (const s of seg.steps.map((n) => steps.get(n)!)) {
      const a = s.action as Action | null;
      if (a && HANDS.has(a.type)) work.hands.get(seg.actor)!.push({ t: s.t, case: key, text: a.type === "read_mail" ? `read_mail 「${work.cases.get(key)!.title}」` : describeAction(a) });
      if (a && ["write_file", "copy_file", "move_file", "send_mail"].includes(a.type)) work.outputs.add(key);
      const read = s.response && readBlob(store, s.response);
      if (a?.type === "ls" && read) work.listings.push({ dir: a.path, text: read });
      if (a?.type === "read_file" && !(changed.get(a.path)! <= s.t) && read && read.startsWith(`${a.path}:\n`)) work.materials.set(a.path, read.slice(a.path.length + 2));
    }
  }
  for (const { visits } of work.days) visits.sort((x, y) => x.from - y.from);
  for (const hands of work.hands.values()) hands.sort((x, y) => x.t - y.t);
  return work;
}

// ---- 1 日の線 ----

const pairKey = (actor: string, key: string) => `${actor}\n${key}`;

/** 1 つの用件の、ひと続きの仕事。ready は、取りかかれるようになった時刻。 */
interface Slot {
  case: string;
  ready: number;
  from: number;
  to: number;
  visit: Visit;
}

/**
 * 仕事の途中に、別の用件の連絡が届いた所。AI の 1 手は途中で止まらないので、AI が手を止めたかではなく、届いた時刻で数える。
 * 今の仕事の残りより長くかかる用件は、手を止めずに後へ回すとみなす。
 * 1 つに当たっている間に届いた次の連絡は、続けて片付けるので同じ 1 回とする。
 */
function interruptionsOf(slots: Slot[], arrivals: { t: number; case: string }[]): { at: number; case: string; by: string[] }[] {
  const out: { at: number; case: string; by: string[] }[] = [];
  let busy = 0;
  for (const m of arrivals) {
    const slot = slots.find((x) => x.from < m.t && m.t < x.to);
    if (!slot || slot.case === m.case) continue;
    const need = slots.filter((x) => x.case === m.case).reduce((n, x) => n + x.to - x.from, 0);
    if (need >= slot.to - m.t) continue;
    const handle = Math.min(need, STRAIN.interruption_min.value * MIN);
    if (m.t <= busy) out.at(-1)!.by.push(m.case);
    else out.push({ at: m.t, case: slot.case, by: [m.case] });
    busy = Math.max(busy, m.t) + handle;
  }
  return out;
}

const duesOf = (w: Work, slots: Slot[]) => [...new Set(slots.flatMap((x) => w.cases.get(x.case)?.due ?? []))];

/** 働いた 5 分までの 1 こま。 */
interface Moment {
  t: number;
  ms: number;
  /** 疲れで増えた長さ（ミリ秒）と、その内訳。 */
  more: number;
  up: Record<Factor, number>;
  /** このこまの終わりまで、続けて働いた長さ（ミリ秒）。 */
  since: number;
  late: boolean;
  /** 締め切りまでの時間を、残りの仕事が埋めている割合。 */
  press: number;
}

/** 1 日を頭からたどり、疲れで増えた分をこまごとに出す。after は、割り込みの後の効いている割合。 */
function* walk(w: Work, slots: Slot[], after: (from: number, to: number) => number): Generator<Moment> {
  if (!slots.length) return;
  const long = Math.min(1, Math.max(0, ((slots.at(-1)!.to - slots[0].from) / MIN - 540) / 180));
  const dueOfCase = (k: string) => w.cases.get(k)?.due;
  const dues = duesOf(w, slots);
  /** 時刻 t に、締め切りまでの時間を残りの仕事がどれだけ埋めているか。 */
  const pressure = (t: number) => Math.max(0, ...dues.map((due) => {
    const left = slots.filter((x) => (dueOfCase(x.case) ?? Infinity) <= due && x.ready <= t).reduce((n, x) => n + Math.max(0, x.to - Math.max(t, x.from)), 0);
    return !left ? 0 : due <= t ? 1 : Math.min(1, left / (due - t));
  }));
  let since = 0; // 続けて働いた長さ
  for (const [i, { from, to }] of slots.entries()) {
    const gap = i ? from - slots[i - 1].to : 0;
    since = gap >= BREAK_MIN * MIN ? since * (1 - STRAIN.recovery.value) : since + gap;
    for (let t = from; t < to; ) {
      const ms = Math.min(5 * MIN, to - t);
      const mid = t + ms / 2;
      const ofDay = mid % 86_400_000;
      const late = ofDay >= LATE_FROM || ofDay < EARLY_UNTIL;
      const press = pressure(mid);
      const rate: Record<Factor, number> = {
        continuous: STRAIN.continuous.value * Math.min(1, Math.max(0, ((since + ms / 2) / MIN - 20) / 100)),
        late: late ? STRAIN.late.value : 0,
        long_day: STRAIN.long_day.value * long,
        interruption: STRAIN.interruption.value * after(t, t + ms),
        deadline: STRAIN.deadline.value * press,
      };
      const logs = FACTORS.map((f) => Math.log1p(rate[f]));
      const all = logs.reduce((x, y) => x + y, 0);
      const more = Math.expm1(all) * ms;
      since += ms;
      yield { t, ms, more, up: Object.fromEntries(FACTORS.map((f, k) => [f, all ? (logs[k] / all) * more : 0])) as Record<Factor, number>, since, late, press };
      t += ms;
    }
  }
}

/** 記録のとおりの時刻で見た、1 人の 1 日。 */
export function dayAsRecorded(w: Work, actor: string) {
  const slots: Slot[] = [];
  for (const v of w.days.find((d) => d.actor === actor)!.visits) {
    const from = Math.max(v.from, slots.at(-1)?.to ?? 0);
    if (v.to > from) slots.push({ case: v.case, ready: v.arrived ?? from, from, to: v.to, visit: v });
  }
  const interruptions = interruptionsOf(slots, w.arrivals.get(actor) ?? []);
  const after = (from: number, to: number) => {
    let [ms, done] = [0, from];
    for (const { at } of interruptions) {
      const [a, b] = [Math.max(done, at), Math.min(to, at + STRAIN.interruption_min.value * MIN)];
      if (b > a) [ms, done] = [ms + b - a, b];
    }
    return ms / (to - from);
  };
  return { slots, interruptions, dues: duesOf(w, slots).sort((x, y) => x - y), moments: [...walk(w, slots, after)] };
}

/** 1 人が、挙げた用件に当たっていた間の手の量と、席を離れてした仕事（分）。 */
export function spentOn(w: Work, actor: string, cases: string[]): { pace: Pace; away: number[] } {
  const visits = w.days.find((d) => d.actor === actor)!.visits.filter((v) => cases.includes(v.case));
  return { pace: sumPace(visits), away: visits.flatMap((v) => v.work.map((x) => x.min)) };
}

export interface Load {
  days: (ReturnType<typeof dayAsRecorded> & { actor: string })[];
  /** 負担（分）= 働いた時間 + 疲れで増えた分。 */
  total: number;
  worked: number;
  extra: Record<Factor, number>;
  /** 休み（10 分以上の空き）の数と、続けて働いた一番長い時間（分）。 */
  breaks: number;
  longest: number;
  late: number;
  from: number;
  to: number;
}

const add = (xs: number[]) => xs.reduce((n, x) => n + x, 0);

/** 1 回の試行の、全員の 1 日を合わせた負担。 */
export function loadOf(w: Work): Load {
  const days = w.days.map(({ actor }) => ({ actor, ...dayAsRecorded(w, actor) }));
  const [slots, moments] = [days.flatMap((d) => d.slots), days.flatMap((d) => d.moments)];
  return {
    days,
    total: add(moments.map((m) => m.ms + m.more)) / MIN,
    worked: add(moments.map((m) => m.ms)) / MIN,
    extra: Object.fromEntries(FACTORS.map((f) => [f, add(moments.map((m) => m.up[f])) / MIN])) as Load["extra"],
    breaks: add(days.map((d) => d.slots.filter((x, i) => i && x.from - d.slots[i - 1].to >= BREAK_MIN * MIN).length)),
    longest: Math.max(0, ...moments.map((m) => m.since)) / MIN,
    late: add(moments.filter((m) => m.late).map((m) => m.ms)) / MIN,
    from: slots.length ? Math.min(...slots.map((x) => x.from)) : 0,
    to: Math.max(0, ...slots.map((x) => x.to)),
  };
}

/** 1 日の様子を見る試行。模擬の社員は仕事を残して終わることがあるので、届いた用件に一番多く手を付けた回だけを使う。 */
export function finished(works: Work[]): Work[] {
  const met = works.map((w) => add(w.days.map((d) => new Set(d.visits.map((v) => v.case).filter((k) => w.arrivals.get(d.actor)!.some((m) => m.case === k))).size)));
  return works.filter((_, i) => met[i] === Math.max(...met));
}

const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

/** 手間の内訳と、疲れの種類。 */
export const BURDENS = {
  read: "読む時間", type: "書く時間", copy: "見て写す時間", operate: "操作する時間", speak: "話す時間", away: "席を離れる時間",
  stretch: "休まず続けて働いた一番長い時間", late: "18 時を過ぎた仕事", long_day: "1 日の始めから終わりまで", interrupt: "仕事の途中で届いた連絡", due: "締め切りの数",
} as const;
export type BurdenOf = keyof typeof BURDENS;
/** 数えたもの 1 つ（試行の中央値）。value は人に見せる量で、load はそれが負担を増やした分（分）。 */
export interface Counted {
  of: BurdenOf;
  unit: "min" | "times";
  value: number;
  load: number;
}

export function countBurden(all: Work[]): Counted[] {
  const works = finished(all);
  const loads = works.map(loadOf);
  const pace = (of: (p: Pace) => number) => median(works.map((w) => of(w.days.map((d) => sumPace(d.visits)).reduce(addPace, noPace())) / MIN));
  const copied = (p: Pace) => (p.typed_chars ? p.copied_chars / p.typed_chars : 0);
  const amount = (of: BurdenOf, value: number): Counted => ({ of, unit: "min", value: round(value), load: value });
  const tired = (of: BurdenOf, factor: Factor, unit: Counted["unit"], value: (l: Load) => number): Counted => ({ of, unit, value: round(median(loads.map(value))), load: median(loads.map((l) => l.extra[factor])) });
  return [
    amount("read", pace((p) => p.read)),
    amount("type", pace((p) => p.type * (1 - copied(p)))),
    amount("copy", pace((p) => p.type * copied(p))),
    amount("operate", pace((p) => p.think + p.operate)),
    amount("speak", pace((p) => p.speak)),
    amount("away", median(works.map((w) => add(w.days.flatMap((d) => d.visits.flatMap((v) => v.work.map((x) => x.min))))))),
    tired("stretch", "continuous", "min", (l) => l.longest),
    tired("late", "late", "min", (l) => l.late),
    tired("long_day", "long_day", "min", (l) => (l.to - l.from) / MIN),
    tired("interrupt", "interruption", "times", (l) => add(l.days.map((d) => d.interruptions.length))),
    tired("due", "deadline", "times", (l) => new Set(l.days.flatMap((d) => d.dues)).size),
  ];
}

/** 用件ごとの手間（1 人分。試行の中央値）。 */
export interface BurdenCase {
  actor: string;
  title: string;
  minutes: number;
  read_chars: number;
  typed_chars: number;
  copied_chars: number;
  /** 一覧や画面で、目当てを探した場所の数。 */
  scanned: number;
  switches: number;
  interruptions: number;
  /** 相手の返事などを待った時間（分）。minutes には入れない。 */
  waited_min: number;
  /** 席を離れる仕事（分）。 */
  away_min: number;
}

/** 1 つの職場の、手間と疲れ（試行の中央値）。 */
export interface BurdenSummary {
  trials: number;
  /** 負担（分）= 働いた時間 + 疲れで増えた分。 */
  total: number;
  worked: number;
  extra: Record<Factor, number>;
  /** 続けて働いた一番長い時間（分）と、10 分以上の休みの数。 */
  longest: number;
  breaks: number;
  late: number;
  interruptions: number;
  /** 手間の多い順。 */
  cases: BurdenCase[];
}

export function summarizeBurden(all: Work[]): BurdenSummary {
  const works = finished(all);
  const loads = works.map(loadOf);
  const mid = (of: (l: Load) => number) => round(median(loads.map(of)));
  const pairs = new Map(works.flatMap((w) => w.days.flatMap((d) => d.visits.map((v) => [pairKey(d.actor, v.case), { actor: d.actor, key: v.case, title: w.cases.get(v.case)!.title }] as const))));
  const cases = [...pairs.values()].map(({ actor, key, title }): BurdenCase => {
    const mine = works.map((w) => w.days.find((d) => d.actor === actor)!.visits.filter((v) => v.case === key));
    const paces = mine.map(sumPace);
    const away = mine.map((vs) => vs.flatMap((v) => v.work).reduce((n, x) => n + x.min, 0));
    const of = (k: keyof Pace) => Math.round(median(paces.map((p) => p[k])));
    return {
      actor,
      title,
      minutes: round(median(paces.map((p, i) => paceMs(p) / MIN + away[i]))),
      read_chars: of("read_chars"),
      typed_chars: of("typed_chars"),
      copied_chars: of("copied_chars"),
      scanned: of("scanned"),
      switches: of("switches"),
      interruptions: median(loads.map((l) => l.days.find((d) => d.actor === actor)!.interruptions.filter((x) => x.case === key).length)),
      waited_min: round(median(works.map((w) => (w.waits.get(pairKey(actor, key)) ?? 0) / MIN))),
      away_min: median(away),
    };
  });
  return {
    trials: all.length,
    total: mid((l) => l.total),
    worked: mid((l) => l.worked),
    extra: Object.fromEntries(FACTORS.map((k) => [k, mid((l) => l.extra[k])])) as Record<Factor, number>,
    longest: mid((l) => l.longest),
    breaks: mid((l) => l.breaks),
    late: mid((l) => l.late),
    interruptions: mid((l) => add(l.days.map((d) => d.interruptions.length))),
    cases: cases.sort((x, y) => y.minutes - x.minutes),
  };
}

const FACTOR_TEXT: Record<Factor, string> = { continuous: "続けて働いた長さ", late: "遅い時刻", long_day: "長い 1 日", interruption: "仕事の途中で届いた連絡", deadline: "締め切り" };

/** 疲れの内訳と、係数の幅・出どころ。 */
export function burdenLines(s: BurdenSummary): string[] {
  const used = FACTORS.filter((f) => s.extra[f] > 0);
  const pct = (n: number) => `${round(n * 100)}%`;
  return [
    `- 負担 ${s.total} 分 = 働いた時間 ${s.worked} 分${used.map((f) => ` + ${FACTOR_TEXT[f]} ${s.extra[f]} 分`).join("")}`,
    `- 続けて働いた一番長い時間 ${s.longest} 分、10 分以上の休み ${s.breaks} 回、仕事の途中で届いた連絡 ${s.interruptions} 回、18 時より後 ${s.late} 分`,
    ...used.map((f) => {
      const c: Coefficient = STRAIN[f];
      return `- ${FACTOR_TEXT[f]}: 最大で ${pct(c.value)} 増える（${pct(c.range[0])}〜${pct(c.range[1])}。[出どころ](${c.source})${c.assumed ? `。測られていない置き方: ${c.assumed}` : ""}）`;
    }),
  ];
}
