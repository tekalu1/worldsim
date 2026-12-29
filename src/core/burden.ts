// 手間と疲れ。試行の記録から、用件ごとの量と 1 日の時間の線を組み立て、2 つの職場のどちらの負担が重いかを言う。AI は使わない。
// - 手間: 手の時間（pace.ts）と、画面の外の仕事（work_time）を、用件ごとに足す
// - 疲れ: 続けて働いた長さ・遅い時刻・長い 1 日・割り込み・締め切りで、同じ 1 分の負担がどれだけ増えるか
// - 比べる: 渡された物が両側で同じ用件は、量を全試行の中央値にそろえる（AI の書きぶりの差を、手間の差にしない）
import type { Action } from "./actions.ts";
import { readBlob, type ActorStepRecord } from "./records.ts";
import { addPace, noPace, PACE, paceMs, type Pace } from "./pace.ts";
import { parseClock, type Scenario, type World } from "./schema.ts";
import { readJson, readJsonl, type RecordStore } from "./store.ts";
import { Q_NUMBERS, rankTest, significant } from "./verdict.ts";
import { buildWorkTrace, type Span } from "./trace.ts";
import { recordsOf } from "./trace-input.ts";
import { BREAK_MIN } from "./trace-segments.ts";
import { alignPeople, amountReasons, base, median, mins, pairCases, sumPace, touchedCases } from "./burden-given.ts";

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

/** 係数と、人の速さの置き方の 1 組。 */
type Setting = Record<keyof typeof STRAIN, number> & { read: number; type: number };
const setting = (pick: (c: Coefficient, key: string) => number, read = 1, type = 1): Setting =>
  ({ ...Object.fromEntries(Object.entries(STRAIN).map(([k, c]) => [k, pick(c, k)])), read, type }) as Setting;
const CENTER = setting((c) => c.value);
/** 人の速さの幅の両端（標準の人の何倍の時間がかかるか）。 */
const ends = { read: [PACE.ja_read.value / PACE.ja_read.range[1], PACE.ja_read.value / PACE.ja_read.range[0]], type: [PACE.ja_compose.value.mid / PACE.ja_compose.range[1], PACE.ja_compose.value.mid / PACE.ja_compose.range[0]] };
/** 速い人から遅い人までの、等しい比の刻み。 */
const SPEEDS = (() => {
  const steps = ([lo, hi]: number[]) => [0, 1, 2, 3, 4].map((i) => lo * (hi / lo) ** (i / 4));
  return steps(ends.read).flatMap((read) => steps(ends.type).map((type) => ({ read, type })));
})();
/** 幅の両端の、全部の組み合わせ。 */
const CORNERS: Setting[] = (() => {
  const keys = [...Object.keys(STRAIN), "read", "type"];
  return Array.from({ length: 2 ** keys.length }, (_, bits) => {
    const end = (k: string) => (bits >> keys.indexOf(k)) & 1;
    return setting((c, k) => c.range[end(k)], ends.read[end("read")], ends.type[end("type")]);
  });
})();

// ---- 仕事の軌跡（trace.ts）から、用件と 1 日へ ----

export interface Case {
  title: string;
  /** 外から渡されたきっかけの、件名（声なら空）・送った人・受けた人・届いた時刻。 */
  subject: string;
  from: string;
  to: string;
  at: number;
  /** 外から渡された依頼の文。 */
  given: string;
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
  other: string;
  days: Day[];
  /** 人ごとの、届いた連絡（時刻と用件。届いた順。手を付けたかは問わない）。 */
  arrivals: Map<string, { t: number; case: string }[]>;
  cases: Map<string, Case>;
  /** 用件で見た資料。path → 渡されたままの中身。 */
  materials: Map<string, Map<string, string>>;
  /** 用件ごとの、書いた物と、書く手間（読む分は除く）・書いた回数。 */
  outputs: Map<string, Map<string, { pace: Pace; times: number }>>;
  /** 用件ごとの、きっかけから後の連絡。 */
  mails: Map<string, { from: string; to: string[]; text: string }[]>;
  /** 用件ごとの、連絡と資料の文。 */
  texts: Map<string, string>;
  /** 画面のアプリを使った用件。 */
  screens: Set<string>;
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
export function readWork(store: RecordStore, input = recordsOf(store), trace = buildWorkTrace(input)): Work {
  const { world } = readJson<{ world: World }>(store, "resolved_world.json")!;
  const scenario = readJson<Scenario>(store, "scenario.json");
  const meta = readJson<{ app_commit?: unknown }>(store, "run_meta.json");
  const { services } = world.infrastructure;
  const work: Work = {
    world, other: JSON.stringify([services, meta?.app_commit ?? null, scenario?.events.filter((e) => (e.action as { kind: string }).kind !== "mail")]),
    days: world.actors.map((a) => ({ actor: a.id, visits: [] })), arrivals: new Map(world.actors.map((a) => [a.id, []])),
    cases: new Map(), materials: new Map(), outputs: new Map(), mails: new Map(), texts: new Map(), screens: new Set(), waits: new Map(),
  };
  const byId = new Map(trace.productions.map((p) => [p.id, p]));
  for (const { key, title, messages } of trace.cases) {
    const all = messages.map((id) => byId.get(id)!);
    // 社員が外へ返した文は、だれの締め切りにもならない
    const due = all.filter((m) => m.source.step === undefined || m.to!.some((id) => work.arrivals.has(id))).reduce<number | undefined>((old, m) => dueOf(`${m.subject ?? ""}\n${m.text}`, m.t) ?? old, undefined);
    const from = (m: (typeof all)[number]) => m.from ?? m.actor ?? "";
    work.cases.set(key, { title, subject: all[0].subject ?? "", from: from(all[0]), to: [...all[0].to!].sort().join(), at: all[0].t, given: all[0].source.step === undefined ? all[0].text : "", due });
    work.mails.set(key, all.slice(1).map((m) => ({ from: from(m), to: m.to!, text: m.text })));
    work.texts.set(key, all.map((m) => m.text).join("\n"));
    for (const m of all) for (const id of m.to!) work.arrivals.get(id)?.push({ t: m.t, case: key });
  }
  for (const xs of work.arrivals.values()) xs.sort((x, y) => x.t - y.t);
  const changed = new Map<string, number>(); // 仕事の中で書かれた物は、渡された資料ではない
  for (const p of trace.productions) if (p.actor && p.place.kind === "file" && !changed.has(p.place.object)) changed.set(p.place.object, p.t);
  const steps = new Map(input.steps.map((s) => [s.step, s]));
  for (const seg of trace.segments) {
    const key = seg.case ?? `own:${seg.actor}`;
    if (!work.cases.has(key)) work.cases.set(key, { title: "自分で始めた仕事", subject: "", from: seg.actor, to: seg.actor, at: 0, given: "" });
    work.days.find((d) => d.actor === seg.actor)!.visits.push(...seg.spans.map((v) => ({ ...v, case: key })));
    work.waits.set(pairKey(seg.actor, key), seg.demand.wait);
    const put = <T>(map: Map<string, T>, empty: T) => map.get(key) ?? map.set(key, empty).get(key)!;
    for (const s of seg.steps.map((n) => steps.get(n)!)) {
      const a = s.action as Action | null;
      const made = (name: string) => {
        const mine = put(work.outputs, new Map<string, { pace: Pace; times: number }>());
        const old = mine.get(name) ?? { pace: noPace(), times: 0 };
        mine.set(name, { pace: addPace(old.pace, { ...(s.pace ?? noPace()), read: 0, read_chars: 0 }), times: old.times + 1 });
      };
      if (a?.type === "read_file" && !(changed.get(a.path)! <= s.t)) {
        const read = s.response && readBlob(store, s.response);
        if (read && read.startsWith(`${a.path}:\n`)) {
          put(work.materials, new Map()).set(a.path, read.slice(a.path.length + 2));
          work.texts.set(key, `${work.texts.get(key) ?? ""}\n${read}`);
        }
      } else if (a?.type === "write_file") made(a.path);
      else if (a?.type === "copy_file" || a?.type === "move_file") made(a.dst);
      else if (a?.type === "send_mail") made(`件名「${a.subject}」のメール`);
      else if (a && /^(goto|click|fill|select|press|look|gui_|app$)/.test(a.type)) work.screens.add(key);
    }
  }
  for (const { visits } of work.days) visits.sort((x, y) => x.from - y.from);
  return work;
}

// ---- 1 日の線 ----

const scale = (p: Pace, k: number) => Object.fromEntries(Object.entries(p).map(([key, v]) => [key, v * k])) as unknown as Pace;
const pairKey = (actor: string, key: string) => `${actor}\n${key}`;

/**
 * 頼まれたのに作らずに終わった物を、作る手間。連絡か資料がパスを挙げ、ほかの試行では作られた物を、残った仕事とみなす。
 * 作った全試行の中央値と、作った試行の半分以上で一緒に起きた席を離れる仕事を返す。
 */
function unmade(works: Work[], w: Work, key: string): Pick<Visit, "pace" | "work"> {
  const files = (x: Work) => [...(x.outputs.get(key)?.keys() ?? [])].filter((path) => path.includes("/"));
  const away = (x: Work) => x.days.flatMap((d) => d.visits.filter((v) => v.case === key).flatMap((v) => v.work));
  const mine = files(w).map(base);
  const out = { pace: noPace(), work: [] as Visit["work"] };
  for (const path of new Set(works.flatMap(files))) {
    if (!w.texts.get(key)?.includes(path) || mine.some((x) => x.includes(base(path).replace(/\.[^.]+$/, "")))) continue;
    const makers = works.filter((x) => x.outputs.get(key)?.has(path));
    out.pace = addPace(out.pace, middle(makers.map((x) => x.outputs.get(key)!.get(path)!.pace)));
    for (const { name, min } of makers.flatMap(away)) {
      if ([...out.work, ...away(w)].some((x) => x.name === name) || makers.filter((x) => away(x).some((y) => y.name === name)).length * 2 < makers.length) continue;
      out.work.push({ name, min });
    }
  }
  return out;
}
const middle = (all: Pace[]) => Object.fromEntries(Object.keys(noPace()).map((k) => [k, median(all.map((p) => p[k as keyof Pace]))])) as unknown as Pace;

/** 同じ物を渡された用件の量を、両側の全試行の中央値にそろえる。席を離れる仕事は、半分以上の試行で起きた物にそろえる。 */
function level(works: Work[], touched: Set<string>): Work[] {
  const typical = new Map<string, { pace: Pace; work: Visit["work"] }>();
  const pairs = new Set(works.flatMap((w) => [...w.arrivals].flatMap(([actor, ms]) => ms.map((m) => pairKey(actor, m.case)).concat(w.days.find((d) => d.actor === actor)!.visits.map((v) => pairKey(actor, v.case))))));
  for (const pair of pairs) {
    const [actor, ...rest] = pair.split("\n");
    const key = rest.join("\n");
    if (touched.has(key)) continue;
    const mine = works.map((w) => w.days.find((d) => d.actor === actor)!.visits.filter((v) => v.case === key));
    const all = mine.map(sumPace);
    const away = mine.map((vs) => vs.flatMap((v) => v.work));
    typical.set(pair, {
      pace: middle(all),
      work: [...new Map(away.flat().map((x) => [x.name, x])).values()].filter((x) => away.filter((xs) => xs.some((y) => y.name === x.name)).length * 2 >= works.length),
    });
  }
  return works.map((w) => ({
    ...w,
    days: w.days.map((day) => {
      const visits = day.visits.map((v) => {
        const mine = day.visits.filter((x) => x.case === v.case);
        const total = paceMs(sumPace(mine));
        const target = typical.get(pairKey(day.actor, v.case));
        if (!target) return v;
        const last = mine.findLast((x) => x.work.length) ?? mine.at(-1);
        return { ...v, pace: scale(target.pace, total ? paceMs(v.pace) / total : 1 / mine.length), work: v === last ? target.work : [] };
      });
      // 受け取ったのに手を付けなかった用件も、人には同じだけ残っている
      for (const key of new Set(w.arrivals.get(day.actor)?.map((m) => m.case))) {
        const target = typical.get(pairKey(day.actor, key));
        if (target && paceMs(target.pace) && !visits.some((v) => v.case === key)) visits.push({ case: key, from: 0, to: 0, ...target, waited: 0 });
        const last = visits.findLast((v) => v.case === key);
        if (!last || !touched.has(key)) continue;
        const left = unmade(works, w, key);
        visits[visits.indexOf(last)] = { ...last, pace: addPace(last.pace, left.pace), work: [...last.work, ...left.work] };
      }
      return { ...day, visits };
    }),
  }));
}

export interface Load {
  /** 負担（分）= 働いた時間 + 疲れで増えた分。 */
  total: number;
  worked: number;
  extra: Record<Factor, number>;
  /** 休み（10 分以上の空き）の数と、続けて働いた一番長い時間（分）。 */
  breaks: number;
  longest: number;
  late: number;
  /** share は、速い人から遅い人までのうち、その割り込みを受ける割合。 */
  interruptions: Interruption[];
  /** 締め切りに追われた時間（分）。 */
  pressed: number;
  dues: number[];
  from: number;
  to: number;
}

const handsMs = (p: Pace, s: Setting) => p.read * s.read + p.type * s.type + p.think + p.operate + p.speak;

/** 1 つの用件の、ひと続きの仕事。ready は、取りかかれるようになった時刻。 */
interface Block {
  case: string;
  ready: number;
  ms: number;
  waited: number;
}
interface Slot extends Block {
  from: number;
  to: number;
}

/**
 * 1 人の 1 日を並べ直す。AI がどの順で開いたかのばらつきを負担の差にしないよう、どちらの職場も同じ決まりで並べる:
 * 始めた用件は終えてから次へ移り、届いている物のうち、締め切りの早い順・届いた順に取りかかる。返事が来てからの続きは、来た後に置く。
 */
function lineUp(w: Work, { actor, visits }: Day, s: Setting): Slot[] {
  const arrivals = w.arrivals.get(actor) ?? [];
  const start = visits[0].from;
  const left: Block[] = [];
  for (const v of visits) {
    const last = left.findLast((x) => x.case === v.case);
    const ms = handsMs(v.pace, s) + v.work.reduce((n, x) => n + x.min * MIN, 0);
    if (last && (v.arrived ?? 0) <= last.ready) {
      last.ms += ms;
      last.waited += v.waited;
    } else left.push({ case: v.case, ready: v.arrived ?? arrivals.find((m) => m.case === v.case)?.t ?? start, ms, waited: v.waited });
  }
  const nth = (x: Block) => arrivals.findIndex((m) => m.case === x.case && m.t >= x.ready);
  const due = (x: Block) => w.cases.get(x.case)?.due ?? Infinity;
  const out: Slot[] = [];
  let clock = start;
  while (left.length) {
    clock = Math.max(clock, Math.min(...left.map((x) => x.ready)));
    const next = left.filter((x) => x.ready <= clock).sort((x, y) => (due(x) === due(y) ? 0 : due(x) - due(y)) || x.ready - y.ready || nth(x) - nth(y))[0];
    left.splice(left.indexOf(next), 1);
    const from = clock + next.waited;
    clock = from + next.ms;
    if (next.ms) out.push({ ...next, from, to: clock });
  }
  return out;
}

/**
 * 仕事の途中に、別の用件の連絡が届いた所。AI の 1 手は途中で止まらないので、AI が手を止めたかではなく、届いた時刻で数える。
 * 今の仕事の残りより長くかかる用件は、手を止めずに後へ回すとみなす。
 * 1 つに当たっている間に届いた次の連絡は、続けて片付けるので同じ 1 回とする。
 */
function interruptionsOf(slots: Slot[], arrivals: { t: number; case: string }[], s: Setting): { at: number; case: string; by: string[] }[] {
  const out: { at: number; case: string; by: string[] }[] = [];
  let busy = 0;
  for (const m of arrivals) {
    const slot = slots.find((x) => x.from < m.t && m.t < x.to);
    if (!slot || slot.case === m.case) continue;
    const need = slots.filter((x) => x.case === m.case).reduce((n, x) => n + x.to - x.from, 0);
    if (need >= slot.to - m.t) continue;
    const handle = Math.min(need, s.interruption_min * MIN);
    if (m.t <= busy) out.at(-1)!.by.push(m.case);
    else out.push({ at: m.t, case: slot.case, by: [m.case] });
    busy = Math.max(busy, m.t) + handle;
  }
  return out;
}

interface Interruption {
  actor: string;
  case: string;
  by: string[];
  share: number;
}

const averaged = new WeakMap<Day, Map<number, { ms: number; stops: Interruption[] }>>();
/**
 * 割り込みの回数と、その後の効いている長さ。届いた瞬間に仕事の途中だったかは数分の偶然で決まり、速さが 1 割違うだけで回数が変わる。
 * 1 つの速さで数えず、人の速さの幅の全体で平均する。
 */
function disturbed(w: Work, day: Day, s: Setting) {
  const known = averaged.get(day) ?? averaged.set(day, new Map()).get(day)!;
  const old = known.get(s.interruption_min);
  if (old) return old;
  const out = { ms: 0, stops: [] as Interruption[] };
  const share = 1 / SPEEDS.length;
  for (const speed of SPEEDS) {
    const at = { ...s, ...speed };
    const slots = lineUp(w, day, at);
    const stops = interruptionsOf(slots, w.arrivals.get(day.actor) ?? [], at);
    for (const { from, to } of slots) {
      let done = from;
      for (const x of stops) {
        const [a, b] = [Math.max(done, x.at), Math.min(to, x.at + s.interruption_min * MIN)];
        if (b > a) [out.ms, done] = [out.ms + (b - a) * share, b];
      }
    }
    for (const x of stops) {
      const same = out.stops.find((y) => y.case === x.case && y.by.join("\n") === x.by.join("\n"));
      if (same) same.share += share;
      else out.stops.push({ actor: day.actor, case: x.case, by: x.by, share });
    }
  }
  out.stops.sort((x, y) => y.share - x.share);
  known.set(s.interruption_min, out);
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
function* walk(w: Work, slots: Slot[], after: (from: number, to: number) => number, s: Setting): Generator<Moment> {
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
    since = gap >= BREAK_MIN * MIN ? since * (1 - s.recovery) : since + gap;
    for (let t = from; t < to; ) {
      const ms = Math.min(5 * MIN, to - t);
      const mid = t + ms / 2;
      const ofDay = mid % 86_400_000;
      const late = ofDay >= LATE_FROM || ofDay < EARLY_UNTIL;
      const press = pressure(mid);
      const rate: Record<Factor, number> = {
        continuous: s.continuous * Math.min(1, Math.max(0, ((since + ms / 2) / MIN - 20) / 100)),
        late: late ? s.late : 0,
        long_day: s.long_day * long,
        interruption: s.interruption * after(t, t + ms),
        deadline: s.deadline * press,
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

/** 記録のとおりの時刻で見た、1 人の 1 日。負担を比べるときのように、並べ直したり量をそろえたりはしない。 */
export function dayAsRecorded(w: Work, actor: string, s: Setting = CENTER) {
  const slots: Slot[] = [];
  for (const v of w.days.find((d) => d.actor === actor)!.visits) {
    const from = Math.max(v.from, slots.at(-1)?.to ?? 0);
    if (v.to > from) slots.push({ case: v.case, ready: v.arrived ?? from, ms: v.to - from, waited: v.waited, from, to: v.to });
  }
  const interruptions = interruptionsOf(slots, w.arrivals.get(actor) ?? [], s);
  const after = (from: number, to: number) => {
    let [ms, done] = [0, from];
    for (const { at } of interruptions) {
      const [a, b] = [Math.max(done, at), Math.min(to, at + s.interruption_min * MIN)];
      if (b > a) [ms, done] = [ms + b - a, b];
    }
    return ms / (to - from);
  };
  return { slots, interruptions, dues: duesOf(w, slots).sort((x, y) => x - y), moments: [...walk(w, slots, after, s)] };
}

/** そろえた量で 1 日を並べ直し、負担を出す。連絡の届いた時刻と自分で待った長さは、記録のまま。 */
export function loadOf(w: Work, s: Setting = CENTER): Load {
  const load: Load = { total: 0, worked: 0, extra: Object.fromEntries(FACTORS.map((f) => [f, 0])) as Load["extra"], breaks: 0, longest: 0, late: 0, interruptions: [], pressed: 0, dues: [], from: Infinity, to: 0 };
  for (const day of w.days) {
    const slots = day.visits.length ? lineUp(w, day, s) : [];
    if (!slots.length) continue;
    const clock = slots.at(-1)!.to;
    const { ms, stops } = disturbed(w, day, s);
    load.interruptions.push(...stops);
    /** 働いた時間のうち、割り込みの後の効いている割合。 */
    const after = Math.min(1, ms / slots.reduce((n, x) => n + x.ms, 0));
    load.from = Math.min(load.from, slots[0].from);
    load.to = Math.max(load.to, clock);
    load.dues.push(...duesOf(w, slots));
    load.breaks += slots.filter((x, i) => i && x.from - slots[i - 1].to >= BREAK_MIN * MIN).length;
    for (const { ms, up, more, since, late, press } of walk(w, slots, () => after, s)) {
      FACTORS.forEach((f) => (load.extra[f] += up[f] / MIN));
      load.worked += ms / MIN;
      load.total += (ms + more) / MIN;
      if (late) load.late += ms / MIN;
      load.pressed += (press * ms) / MIN;
      load.longest = Math.max(load.longest, since / MIN);
    }
  }
  return load;
}

// ---- 比べる ----

/** 差が、どの回どうしを比べてもこの割合に収まれば「差が無い」と言う（決めごと）。差があれば言えるだけの回数を流したときに限る。 */
const SAME = 0.05;
/** 係数の幅の端での逆向きの差が、中心の値での差のこの割合までなら、並んだとみなす（決めごと）。 */
const TIE = 0.1;

export interface BurdenReason {
  kind: "amount" | Factor;
  /** B − A（分。中央値の差）。 */
  minutes: number;
  text: string;
}

/** 手間の内訳と、疲れの種類。 */
export type BurdenOf = "read" | "type" | "copy" | "operate" | "speak" | "away" | "stretch" | "late" | "long_day" | "interrupt" | "due";
/** 効いたものの 1 行。a・b は人に見せる量（続けて働いた一番長い時間・割り込みの回数など）で、share は負担の差のうち何割を占めたか。 */
export interface BurdenRow {
  of: BurdenOf;
  a: number;
  b: number;
  unit: "min" | "times";
  /** 重い方を重くした分だけを足して 1 になる。どちらが重いと言えないときは無い。 */
  share?: number;
}

export interface BurdenResult {
  verdict: "a" | "b" | "same" | "unclear";
  p: number;
  /** 量をそろえた後の値。 */
  a: BurdenSummary;
  b: BurdenSummary;
  /** 重い方の理由（効いた順）。差が無い・まだ言えないときは、両方に共通の負担。 */
  reasons: BurdenReason[];
  /** 両側の値を並べた表（効いた順。どちらにも無いものは出さない）。 */
  rows: BurdenRow[];
}

const clock = (ms: number) => `${Math.floor((ms / 3_600_000) % 24)}:${String(Math.floor((ms / MIN) % 60)).padStart(2, "0")}`;
/** 割り込みの回数（速い人から遅い人までの平均）。 */
const stopsOf = (xs: Interruption[]) => xs.reduce((n, x) => n + x.share, 0);
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

export function compareBurden(before: Work[], after: Work[]): BurdenResult {
  // 人と用件の両方をそろえてから比べる。この先は、どちらの側にも同じ人がいるとみなしてよい
  const people = alignPeople([...before, ...after]);
  const a = people.slice(0, before.length);
  const b = pairCases(a, people.slice(before.length));
  const touched = touchedCases(a, b);
  const all = level([...a, ...b], touched);
  const [wa, wb] = [all.slice(0, a.length), all.slice(a.length)];
  const [la, lb] = [wa.map((w) => loadOf(w)), wb.map((w) => loadOf(w))];
  const totals = (ls: Load[]) => ls.map((l) => round(l.total, 3));
  const test = rankTest(totals(la), totals(lb));
  const sure = significant([test], Q_NUMBERS).flags[0];
  const side = Math.sign(test.rankDelta);
  const [ma, mb] = [median(totals(la)), median(totals(lb))];
  // 係数の幅のどこを取っても逆の向きにならないときだけ、重いと言う（遅い人では休みが埋まるなど、端で並ぶことはある）
  const steady = sure && CORNERS.every((s) => {
    const [x, y] = [wa, wb].map((ws) => median(ws.map((w) => loadOf(w, s).total)));
    return ((y - x) / x) * side >= -TIE * Math.abs((mb - ma) / ma);
  });
  const spread = Math.max(...totals(la).flatMap((x) => totals(lb).map((y) => Math.abs(x - y)))) / Math.max(ma, mb, 1);
  // 違いのある用件に手を付けずに終わった試行があれば、差が無いとは言わない
  const done = all.every((w) => [...w.arrivals].every(([actor, ms]) => ms.every((m) => !touched.has(m.case) || w.days.some((d) => d.actor === actor && d.visits.some((v) => v.case === m.case)))));
  const enough = done && rankTest(la.map((_, i) => i), lb.map((_, i) => la.length + i)).p <= Q_NUMBERS;
  const verdict = steady ? (side > 0 ? "b" : "a") : !sure && spread <= SAME && enough ? "same" : "unclear";
  return { verdict, p: test.p, a: summarizeBurden(wa), b: summarizeBurden(wb), reasons: verdict === "a" || verdict === "b" ? why(verdict, wa, wb, la, lb, touched) : common(wa, wb), rows: rowsOf(verdict, wa, wb, la, lb) };
}

function rowsOf(verdict: BurdenResult["verdict"], wa: Work[], wb: Work[], la: Load[], lb: Load[]): BurdenRow[] {
  const pace = (of: (p: Pace) => number) => (w: Work) => of(w.days.map((d) => sumPace(d.visits)).reduce(addPace, noPace())) / MIN;
  const copied = (p: Pace) => (p.typed_chars ? p.copied_chars / p.typed_chars : 0);
  const amounts: [BurdenOf, (w: Work) => number][] = [
    ["read", pace((p) => p.read)],
    ["type", pace((p) => p.type * (1 - copied(p)))],
    ["copy", pace((p) => p.type * copied(p))],
    ["operate", pace((p) => p.think + p.operate)],
    ["speak", pace((p) => p.speak)],
    ["away", (w) => w.days.flatMap((d) => d.visits.flatMap((v) => v.work)).reduce((n, x) => n + x.min, 0)],
  ];
  const tired: [BurdenOf, Factor, BurdenRow["unit"], (l: Load) => number][] = [
    ["stretch", "continuous", "min", (l) => l.longest],
    ["late", "late", "min", (l) => l.late],
    ["long_day", "long_day", "min", (l) => (l.to - l.from) / MIN],
    ["interrupt", "interruption", "times", (l) => stopsOf(l.interruptions)],
    ["due", "deadline", "times", (l) => new Set(l.dues).size],
  ];
  const side = verdict === "a" ? -1 : 1;
  const rows = [
    ...amounts.map(([of, f]) => ({ of, unit: "min" as const, a: median(wa.map(f)), b: median(wb.map(f)), more: side * (median(wb.map(f)) - median(wa.map(f))) })),
    // 負担を増やさない長さ（短い 1 日の長さなど）は、並べても比べるものにならない
    ...tired.filter(([, k]) => [la, lb].some((ls) => median(ls.map((l) => l.extra[k])) > 0)).map(([of, k, unit, f]) => ({ of, unit, a: median(la.map(f)), b: median(lb.map(f)), more: side * (median(lb.map((l) => l.extra[k])) - median(la.map((l) => l.extra[k]))) })),
  ];
  const all = rows.reduce((n, r) => n + Math.max(0, r.more), 0);
  const told = verdict === "a" || verdict === "b";
  return rows
    .filter((r) => round(r.a) || round(r.b))
    .sort((x, y) => (told ? Math.max(0, y.more) - Math.max(0, x.more) : 0))
    .map(({ of, unit, a, b, more }) => ({ of, a: round(a), b: round(b), unit, ...(told ? { share: all ? round(Math.max(0, more) / all, 3) : 0 } : {}) }));
}

function why(verdict: "a" | "b", wa: Work[], wb: Work[], la: Load[], lb: Load[], touched: Set<string>): BurdenReason[] {
  const [heavy, light, lh, ll, H, L] = verdict === "a" ? [wa, wb, la, lb, "A", "B"] : [wb, wa, lb, la, "B", "A"];
  const sign = verdict === "b" ? 1 : -1;
  const out: { more: number; kind: BurdenReason["kind"]; text: string }[] = amountReasons(heavy, light, touched, H, L).map((r) => ({ ...r, kind: "amount" }));
  const mid = (ls: Load[], of: (l: Load) => number) => median(ls.map(of));
  const both = (of: (l: Load) => number, unit: string, digits = 0) => `、${H} は ${round(mid(lh, of), digits)}${unit}、${L} は ${round(mid(ll, of), digits)}${unit}`;
  const names = (l: Load[], w: Work[], of: "case" | "by") => [...new Set(l.flatMap((x, i) => x.interruptions.flatMap((y) => [y[of]].flat().map((k) => `「${w[i].cases.get(k)?.title}」`))))].slice(0, 3).join("");
  const texts: Record<Factor, () => string> = {
    continuous: () => `続けて働く時間が長い。休まずに続いた一番長い時間は${both((l) => l.longest, " 分")}、10 分以上の休みは${both((l) => l.breaks, " 回")}。休みで疲れが戻らないまま次の仕事に入るので、同じ量でも後の仕事ほど重くなる`,
    late: () => `遅い時刻まで働く。18 時より後の仕事は${both((l) => l.late, " 分")}（${H} は ${clock(mid(lh, (l) => l.to))} まで、${L} は ${clock(mid(ll, (l) => l.to))} まで）。疲れのたまった遅い時刻は、同じ量でも負担と間違いが増える`,
    long_day: () => `1 日が長い。始めから終わりまで${both((l) => (l.to - l.from) / MIN, " 分")}`,
    interruption: () => `仕事の途中で連絡が届く。すぐ片付けられる別の用件が、仕事の途中に届いた回数（続けて届いた物は 1 回。速い人から遅い人までの平均）は${both((l) => stopsOf(l.interruptions), " 回", 1)}。${names(lh, heavy, "case")}の途中に${names(lh, heavy, "by")}が届き、中断と再開をくり返すと頭の負担が増える`,
    deadline: () => `締め切りが重なる。${H} の締め切りは ${[...new Set(lh.flatMap((l) => l.dues))].sort((x, y) => x - y).map(clock).join("・") || "無し"}、${L} は ${[...new Set(ll.flatMap((l) => l.dues))].sort((x, y) => x - y).map(clock).join("・") || "無し"}。締め切りまでの時間を残りの仕事が埋め、追われて働く時間は${both((l) => l.pressed, " 分")}相当`,
  };
  for (const f of FACTORS) out.push({ more: mid(lh, (l) => l.extra[f]) - mid(ll, (l) => l.extra[f]), kind: f, text: texts[f]() });
  const useful = out.filter((r) => r.more > 0).sort((x, y) => y.more - x.more);
  const top = useful[0]?.more ?? 0;
  return useful.filter((r) => r.more >= top * 0.2).slice(0, 3).map((r) => ({ kind: r.kind, minutes: round(sign * r.more), text: r.text }));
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
  /** 負担（分）= 働いた時間 + 疲れで増えた分。range は、係数と人の速さの幅を取ったとき。 */
  total: number;
  range: [number, number];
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

export function summarizeBurden(works: Work[]): BurdenSummary {
  const loads = works.map((w) => loadOf(w));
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
      interruptions: round(median(loads.map((l) => stopsOf(l.interruptions.filter((x) => x.actor === actor && x.case === key))))),
      waited_min: round(median(works.map((w) => (w.waits.get(pairKey(actor, key)) ?? 0) / MIN))),
      away_min: median(away),
    };
  });
  const ends = CORNERS.map((s) => median(works.map((w) => loadOf(w, s).total)));
  return {
    trials: works.length,
    total: mid((l) => l.total),
    range: [round(Math.min(...ends)), round(Math.max(...ends))],
    worked: mid((l) => l.worked),
    extra: Object.fromEntries(FACTORS.map((k) => [k, mid((l) => l.extra[k])])) as Record<Factor, number>,
    longest: mid((l) => l.longest),
    breaks: mid((l) => l.breaks),
    late: mid((l) => l.late),
    interruptions: mid((l) => stopsOf(l.interruptions)),
    cases: cases.sort((x, y) => y.minutes - x.minutes),
  };
}

/** 差が無いときに、両方に共通の負担を言う。 */
function common(wa: Work[], wb: Work[]): BurdenReason[] {
  const works = [...wa, ...wb];
  const s = summarizeBurden(works);
  const both = s.cases.filter((c) => [wa, wb].every((side) => side.some((w) => [...w.cases.values()].some((x) => x.title === c.title))));
  const sum = (k: "read_chars" | "typed_chars") => s.cases.reduce((n, c) => n + c[k], 0);
  return [{
    kind: "amount",
    minutes: 0,
    text: `どちらにも同じ仕事がある: ${both.slice(0, 4).map((c) => `「${c.title}」（${mins(c.minutes)}）`).join("、")}。働く時間は ${mins(s.worked)}（読む字 ${sum("read_chars")}、打つ字 ${sum("typed_chars")}）、続けて働く一番長い時間は ${mins(s.longest)}、10 分以上の休みは ${s.breaks} 回、仕事の途中で届いた連絡は ${s.interruptions} 回、終わりは ${clock(median(works.map((w) => loadOf(w).to)))}`,
  }];
}

const FACTOR_TEXT: Record<Factor, string> = { continuous: "続けて働いた長さ", late: "遅い時刻", long_day: "長い 1 日", interruption: "仕事の途中で届いた連絡", deadline: "締め切り" };

/** 疲れの内訳と、係数の幅・出どころ。 */
export function burdenLines(s: BurdenSummary): string[] {
  const used = FACTORS.filter((f) => s.extra[f] > 0);
  const pct = (n: number) => `${round(n * 100)}%`;
  return [
    `- 負担 ${s.total} 分（係数の幅を取ると ${s.range[0]}〜${s.range[1]} 分）= 働いた時間 ${s.worked} 分${used.map((f) => ` + ${FACTOR_TEXT[f]} ${s.extra[f]} 分`).join("")}`,
    `- 続けて働いた一番長い時間 ${s.longest} 分、10 分以上の休み ${s.breaks} 回、仕事の途中で届いた連絡 ${s.interruptions} 回、18 時より後 ${s.late} 分`,
    ...used.map((f) => {
      const c: Coefficient = STRAIN[f];
      return `- ${FACTOR_TEXT[f]}: 最大で ${pct(c.value)} 増える（${pct(c.range[0])}〜${pct(c.range[1])}。[出どころ](${c.source})${c.assumed ? `。測られていない置き方: ${c.assumed}` : ""}）`;
    }),
  ];
}
