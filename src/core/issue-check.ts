// 課題が言い切ることと、それを出す前の検査。題は、挙げた回の全部で本当になる言い方だけを使う。
// 検査は、拾った規則の数え方（trace・flow・burden）を使わず、手と事実の記録だけを読んで回ごとに確かめる。
import type { Action } from "./actions.ts";
import type { TrialRecord } from "./issue-finds.ts";
import { personOf } from "./names.ts";
import type { ActorStepRecord, FactBase } from "./records.ts";
import { formatClock } from "./schema.ts";
import { BREAK_MIN } from "./trace-segments.ts";
import { similarity, SLOW_REPLY_MIN, topicOf } from "./work-flow.ts";

const MIN = 60_000;

/** 読み書きした物。object は、ファイルの場所・メールの番号・画面の場所。 */
export interface Thing { object: string; title: string }
/** 1 回の記録について、課題の題が言い切ること。人は id、時刻は仮想ミリ秒。 */
export type Claim =
  | { says: "copied"; about: string | null; from: Thing; to: Thing[] }
  | { says: "redone"; about: string; things: Thing[]; after: string }
  | { says: "scratch"; things: Thing[] }
  | { says: "searched"; about: string; places: Thing[] }
  | { says: "rest"; from: number; to: number; cases: string[]; away: boolean; stops: number }
  | { says: "stops"; from: number; to: number; stops: number }
  | { says: "late"; min: number }
  | { says: "due"; cases: string[]; dues: number[] }
  | { says: "unseen"; from: string; fact: string; voice: boolean }
  | { says: "waited"; on: string; ask: string; back?: string }
  | { says: "many"; to: string[]; asks: string[] }
  | { says: "asked"; from: string[]; asks: string[] };
/** 検査にかける 1 回分。評価役が挙げた回は、言い切る形が決まっていないので、挙げた物だけを確かめる。 */
export interface Event { trial: number; actor: string | null; steps: number[]; facts: string[]; claim?: Claim; said?: string }

// ---- 題 ----

export const hhmm = (ms: number) => formatClock(ms).slice(0, 5).replace(/^0/, "");
export const length = (min: number) => {
  const n = Math.round(min);
  return [n >= 60 ? `${Math.floor(n / 60)} 時間` : "", n % 60 || n < 60 ? `${n % 60} 分` : ""].filter(Boolean).join(" ");
};
/** 回によって違う数は、幅で言う。 */
const count = (ns: number[], unit: string) => `${[...new Set([Math.min(...ns), Math.max(...ns)])].join("〜")} ${unit}`;
/** 回によって違う長さは、どの回でも本当の「以上」で言う。 */
const least = (mins: number[]) => (new Set(mins.map(Math.round)).size === 1 ? length(mins[0]) : `${length(Math.floor(Math.min(...mins) / 10) * 10)}以上`);
/** どの回にもある名前。 */
const always = (all: Thing[][]) => all[0].find(({ title }) => all.every((xs) => xs.some((x) => x.title === title)))?.title;

type Of<K extends Claim["says"]> = Extract<Claim, { says: K }>;
const TITLES: { [K in Claim["says"]]: (all: Of<K>[], actor: string, name: (id: string) => string) => string } = {
  copied(all) {
    const [from, to, ns] = [always(all.map((c) => [c.from])), always(all.map((c) => c.to)), all.map((c) => c.to.length)];
    if (!from) return `${all[0].about ? `「${all[0].about}」で、` : ""}同じ内容を ${count(ns, "か所")}に書き写している`;
    return Math.max(...ns) === 1 ? `「${from}」と同じ内容を、${to ? `「${to}」` : "別の物"}にも書いている` : `「${from}」の内容を ${count(ns, "か所")}に書き写している`;
  },
  redone(all) {
    const [thing, ns] = [always(all.map((c) => c.things)), all.map((c) => c.things.length)];
    if (!thing) return `「${all[0].about}」で、できた物を後から書き直している`;
    return `できた「${thing}」${Math.max(...ns) === 1 ? "" : `など ${count(ns, "つ")}`}を、後から書き直している`;
  },
  scratch: (all) => `「${all[0].things[0].title}」と同じ形の物を、${count(all.map((c) => c.things.length), "回")}はじめから書いている`,
  searched: (all) => `「${all[0].about}」の答えを、${count(all.map((c) => c.places.length), "か所")}から探している`,
  rest(all) {
    const [ns, stops] = [all.map((c) => c.cases.length), all.map((c) => c.stops)];
    const one = Math.max(...ns) === 1 && new Set(all.map((c) => c.cases[0])).size === 1;
    const late = one ? `休むと「${all[0].cases[0]}」が遅れ` : Math.min(...ns) ? `休むと ${count(ns, "件の仕事")}が遅れ` : "";
    const away = all.every((c) => c.away);
    const why = late ? `${late}${away ? "、席を離れる仕事もある" : "る"}ので、` : away ? "席を離れる仕事が続き、" : "続けて ";
    return `${why}${least(all.map((c) => (c.to - c.from) / MIN))}休め${Math.min(...stops) ? `ず、${count(stops, "回")}割り込まれる` : "ない"}`;
  },
  stops: (all) => `1 日に ${count(all.map((c) => c.stops), "回")}割り込まれる`,
  late: (all) => `18:00 を過ぎてから ${least(all.map((c) => c.min))}働いている`,
  due(all) {
    const [ds, n] = [all.flatMap((c) => c.dues), count(all.map((c) => c.cases.length), "つ")];
    const [a, b] = [Math.min(...ds), Math.max(...ds)];
    return a === b ? `${hhmm(a)} の締め切りが ${n}重なる` : `締め切りが ${hhmm(a)} から ${hhmm(b)} までに ${n}ある`;
  },
  unseen: ([{ from, voice }], actor, name) => (voice ? `${name(from)}の声が、${name(actor)}に届いていない` : `${name(from)}からの連絡を、${name(actor)}が最後まで開いていない`),
  waited(all, actor, name) {
    const [on, back] = [name(all[0].on), all.filter((c) => c.back).length];
    return back === all.length ? `${on}の返事が来るまで、${name(actor)}の仕事が止まる` : back ? `${on}の返事を待って、${name(actor)}の仕事が止まる` : `${on}の返事が無く、${name(actor)}が待ったまま終わる`;
  },
  many: (all, actor, name) => `1 つの用件を進めるのに、${name(actor)}が ${count(all.map((c) => c.to.length), "人")}に確かめている`,
  asked(all, actor, name) {
    const [from, n] = [new Set(all.flatMap((c) => c.from)), count(all.map((c) => c.asks.length), "回")];
    return from.size === 1 ? `${name([...from][0])}が${name(actor)}に、同じことを ${n}聞いている` : `${name(actor)}に、同じことが ${n}聞かれている`;
  },
};
/** 挙げた回の全部で本当になる題。all は、同じ課題の、回ごとに 1 つずつ。 */
export const titleOf = (all: Claim[], actor: string, name: (id: string) => string): string => (TITLES[all[0].says] as (all: Claim[], actor: string, name: (id: string) => string) => string)(all, actor, name);

// ---- 検査 ----

/** 席を離れる仕事をしていた間。続けて頼まれた用事は、記録される時刻が同じでも、1 つずつ済ませる。 */
export function awayAt(f: FactBase): { from: number; to: number } {
  const [h, m, s] = String(f.start ?? formatClock(f.t)).split(":").map(Number);
  const from = f.t + Math.max(0, (h * 60 + m) * MIN + s * 1000 - (f.t % (24 * 60 * MIN)));
  return { from, to: from + Number(f.minutes) * MIN };
}

const clean = (s: string) => s.normalize("NFKC").replace(/[\s\p{P}\p{S}]/gu, "");
/** a を区切りの記号で切った言葉のうち、b にもそのままあるものの割合（字の数）。表の列の順を替えて写しても、言葉は残る。 */
function shared(a: string, b: string): number {
  const [words, other] = [a.normalize("NFKC").split(/[\s\p{P}\p{S}]+/u).filter((x) => x.length > 1), b.normalize("NFKC")];
  const chars = (xs: string[]) => xs.reduce((n, x) => n + x.length, 0);
  return chars(words.filter((x) => other.includes(x))) / Math.max(1, chars(words));
}
/** 写しと呼ぶ物は、どちらかの言葉のこれ以上が、もう片方にもある。 */
const COPIED = 0.5;
/** 同じ問いと呼ぶ連絡の、字の重なり。 */
const ALIKE = 0.15;

const act = (s: ActorStepRecord) => s.action as Action | null;
const text = (f: FactBase, s?: ActorStepRecord) => {
  const a = s && act(s);
  return String(f.body ?? f.text ?? f.content ?? (f.change as { after?: string } | undefined)?.after ?? (a?.type === "send_mail" ? a.body : a?.type === "write_file" ? a.content : ""));
};

/** x（id・アドレスか、その並び）が、その人を指すか。 */
const points = (r: TrialRecord, who: string, x: unknown) => [x].flat().some((v) => typeof v === "string" && (personOf(r.people, v)?.id ?? v) === (personOf(r.people, who)?.id ?? who));

/** 挙げた手・事実と、評価役の文に出てくるファイルが、その回の記録にあるか。 */
function cited(r: TrialRecord, e: Event): boolean {
  // 挙げた手と事実が 1 つもその回に無ければ、起きたと言えない。社員の話なら、その人がしたことか、その人に届いたことが要る。
  // 誰に届いたかは、同じ手の別の事実（送った連絡）にあることが多いので、挙げた事実と同じ手の事実も見る
  const named = r.facts.filter((f) => e.facts.includes(f.id!));
  const done = new Set([...e.steps, ...named.flatMap((f) => f.step ?? [])]);
  const inside = r.trace.people.some((p) => p.id === e.actor);
  const about: unknown[] = [...r.steps.filter((s) => done.has(s.step)).map((s) => s.actor), ...r.facts.filter((f) => named.includes(f) || (f.step !== undefined && done.has(f.step))).map((f) => [f.actor, f.people, f.to, f.heard_by].flat())];
  if (!about.some((x) => !inside || points(r, e.actor!, x))) return false;
  const files = [...(e.said ?? "").matchAll(/(?<=\/)[^\s/、。「」『』()（）`"'*]+?\.[a-z0-9]{2,5}(?![a-z0-9])/gi)].map(([x]) => x);
  return !files.length || files.every((x) => [...r.steps.map((s) => JSON.stringify([s.action, s.result])), ...r.facts.map((f) => JSON.stringify(f))].some((s) => s.includes(x)));
}

/** 題が言い切ることが、その回の記録で本当か。 */
function holds(r: TrialRecord, e: Event & { actor: string }, c: Claim): boolean {
  const steps = new Map(r.steps.map((s) => [s.step, s]));
  const facts = new Map(r.facts.map((f) => [f.id, f]));
  const mine = r.steps.filter((s) => s.actor === e.actor);
  const is = (who: string, x: unknown) => points(r, who, x);
  const end = Math.max(...r.facts.map((f) => f.t), ...r.steps.map((s) => s.t));
  const on = (s: ActorStepRecord, page: string) => !!s.observation?.screen && s.observation.screen.url.split(/[?#]/)[0].replace(/\/$/, "") === page;
  /** その人が、その物に書いた時刻と中身。 */
  const writes = (object: string) => {
    const screen = mine.filter((s) => on(s, object) && ["fill", "select"].includes(act(s)?.type ?? "")).map((s) => ({ t: s.t, step: s.step as number | undefined, text: [(act(s) as { text?: string }).text ?? ""].join() }));
    const app = r.facts.filter((f) => f.type === "app_event" && f.actor === e.actor && (f.change as { object?: string } | undefined)?.object === object).map((f) => ({ t: f.t, step: f.step, text: text(f) }));
    const fields = [...screen, ...app]; // 欄は 1 つずつ打つので、つないだものを 1 つの物の中身とする
    return [
      ...fields.slice(-1).map((x) => ({ ...x, text: fields.map((f) => f.text).join("\n") })),
      ...r.facts.filter((f) => f.actor === e.actor && (f.type === "mail_sent" ? f.mail_id === object : ["file_created", "file_modified"].includes(f.type) && f.path === object)).map((f) => ({ t: f.t, step: f.step, text: text(f, steps.get(f.step!)) })),
    ];
  };
  /** その人が、その物を開いた時刻と、見えた中身。 */
  const opens = (object: string) => mine.flatMap((s) => {
    const a = act(s);
    const read = (a?.type === "read_file" && (a.path === object || s.result.startsWith(`${object}:\n`))) || (a?.type === "read_mail" && a.id === object);
    return read || on(s, object) ? [{ t: s.t, step: s.step, text: read ? s.result : (s.snapshot && r.store.readText(s.snapshot)) || s.result }] : [];
  });
  /** 手を動かしていた間と、席を離れる仕事をしていた間。 */
  const busy = [
    ...mine.filter((s) => s.pace && !["wait", "finish"].includes(act(s)?.type ?? "finish")).map((s) => ({ from: s.began ?? s.t, to: s.t })),
    ...r.facts.filter((f) => f.type === "work_time" && is(e.actor, (f.people as string[] | undefined) ?? f.actor)).map(awayAt),
  ].sort((a, b) => a.from - b.from);
  /** その人が、間 from〜to に受け取った連絡。 */
  const got = (from: number, to: number) => r.facts.filter((f) => ["mail_sent", "say"].includes(f.type) && f.t >= from && f.t <= to && is(e.actor, f.to ?? f.heard_by) && f.actor !== e.actor);
  const topic = (f: FactBase) => topicOf(String(f.subject ?? text(f))).replace(/\s/g, "");
  const named = (f: FactBase, title: string) => topic(f).startsWith(title.replace(/\s|…$/g, ""));
  /** 声には題が無いので、その後に相手へ話していれば返事とみなす。 */
  const answered = (ask: FactBase, by: string) => r.facts.some((f) => f.type === ask.type && f.t >= ask.t && f !== ask && f.actor === by && is(String(ask.actor ?? ask.from), f.to ?? f.heard_by) && (ask.subject === undefined || topic(f) === topic(ask)));

  const checks: { [K in Claim["says"]]: (c: Of<K>) => boolean } = {
    copied: ({ from, to }) => new Set(to.map((x) => x.object)).size === to.length && to.every((x) => writes(x.object).some((w) =>
      [...opens(from.object), ...writes(from.object)].some((s) => s.t <= w.t && s.step !== w.step && Math.max(shared(w.text, s.text), shared(s.text, w.text)) >= COPIED))),
    redone({ things, after }) {
      const cause = facts.get(after);
      const read = cause ? (cause.type === "mail_sent" ? opens(String(cause.mail_id)).map((x) => x.t) : [cause.t]) : [];
      return things.length > 0 && things.every((x) => {
        const all = writes(x.object);
        return read.some((t) => all.some((a) => a.t <= t && all.some((b) => b.t > t && clean(b.text) !== clean(a.text))));
      });
    },
    // 前に書いた物を開いてから書いたなら、はじめからではない
    scratch: ({ things }) => new Set(things.map((x) => x.object)).size === things.length && things.every((x, i) => {
      const [w] = writes(x.object);
      const step = w && steps.get(w.step!);
      return !!step && ["write_file", "send_mail", "app", "fill", "select"].includes(act(step)?.type ?? "") && !things.slice(0, i).some((y) => opens(y.object).some((o) => o.t <= w.t && writes(y.object).some((v) => v.t < o.t)));
    }),
    searched: ({ places }) => new Set(places.map((x) => x.object)).size === places.length && places.every((x) => opens(x.object).some((o) => e.steps.includes(o.step) || e.steps.includes(o.step + 1))),
    rest({ from, to, cases, away, stops }) {
      const inside = busy.filter((x) => x.to > from && x.from < to);
      if (away && !r.facts.some((f) => f.type === "work_time" && awayAt(f).to > from && awayAt(f).from < to)) return false;
      let last = from;
      const rested = inside.some((x) => {
        const gap = x.from - last;
        last = Math.max(last, x.to);
        return gap >= BREAK_MIN * MIN;
      });
      return !rested && to - last < BREAK_MIN * MIN && cases.every((c) => got(0, to).some((f) => named(f, c))) && (!stops || checks.stops({ says: "stops", from, to, stops }));
    },
    stops: ({ from, to, stops }) => got(from, to).filter((f) => busy.some((x) => x.from < f.t && f.t < x.to)).length >= stops,
    late({ min }) {
      const line = 18 * 60 * MIN;
      let [ms, last] = [0, line];
      for (const x of busy) {
        ms += Math.max(0, x.to - Math.max(x.from, last));
        last = Math.max(last, x.to);
      }
      return Math.abs(ms / MIN - min) <= Math.max(2, min * 0.1);
    },
    due: ({ cases, dues }) => {
      const said = (s: string, at: number) => {
        const [h, m] = [Math.floor(at / 60 / MIN), Math.round(at / MIN) % 60];
        const x = s.normalize("NFKC").replace(/\s/g, "");
        return [...(m ? [`${h}時${m}分`] : [`${h}時`, ...(h === 12 ? ["正午"] : [])]), ...(m === 30 ? [`${h}時半`] : []), ...(h > 12 ? [`午後${h - 12}時`] : []), `${h}:${String(m).padStart(2, "0")}`].some((w) => x.includes(w));
      };
      const mails = got(0, end);
      return cases.every((c) => mails.some((f) => named(f, c) && dues.some((d) => said(`${f.subject ?? ""}\n${text(f)}`, d))));
    },
    unseen({ from, fact, voice }) {
      const f = facts.get(fact);
      if (!f || !is(from, f.actor ?? f.from)) return false;
      if (voice) return !mine.some((s) => s.observation?.heard?.includes(fact));
      const noticed = r.facts.find((x) => x.type === "mail_received" && x.actor === e.actor && x.mail_id === f.mail_id)?.t ?? f.t;
      const shown = clean(text(f));
      return end - noticed >= SLOW_REPLY_MIN * MIN && !answered(f, e.actor) && !(f.mail_id && opens(String(f.mail_id)).length) && !mine.some((s) => s.t >= f.t && shown.length >= 12 && clean(s.result).includes(shown));
    },
    waited({ on: to, ask, back }) {
      const [f, b] = [facts.get(ask), back === undefined ? undefined : facts.get(back)];
      if (!f || f.actor !== e.actor || !is(to, f.to ?? f.heard_by) || (back !== undefined && (!b || b.actor !== to || b.t < f.t))) return false;
      const until = b?.t ?? end;
      const waits = mine.flatMap((s, i) => (act(s)?.type === "wait" ? [Math.min(until, mine[i + 1] ? mine[i + 1].began ?? mine[i + 1].t : end) - Math.max(f.t, s.t)] : []));
      return (back !== undefined || !answered(f, to)) && waits.reduce((n, ms) => n + Math.max(0, ms), 0) >= SLOW_REPLY_MIN * MIN;
    },
    many: ({ to, asks }) => new Set(to).size === to.length && to.every((x) => asks.some((id) => facts.get(id)?.actor === e.actor && is(x, facts.get(id)!.to ?? facts.get(id)!.heard_by))),
    asked({ from, asks }) {
      const all = asks.map((id) => facts.get(id));
      return new Set(asks).size === asks.length && all.every((f) => !!f && is(e.actor, f.to ?? f.heard_by) && from.some((x) => is(x, f.actor ?? f.from))) &&
        all.slice(1).every((f) => all.some((g) => g !== f && similarity(`${topic(f!)} ${text(f!)}`, `${topic(g!)} ${text(g!)}`) >= ALIKE));
    },
  };
  return (checks[c.says] as (c: Claim) => boolean)(c);
}

/** 課題にする前の検査。どの回のどの出来事も、課題の一覧に入る前にここを通す。記録に無い回は、確かめられないので通さない。 */
export function checker(records: TrialRecord[]): (e: Event) => boolean {
  const byTrial = new Map(records.map((r) => [r.trial, r]));
  return (e) => {
    const r = byTrial.get(e.trial);
    // 起きたと言うのに、した手が 1 つも挙がらない回は、根拠も大きさも出せないので数えない。規則が拾った出来事（claim）は、下で記録と照らす
    if (!r || !cited(r, e) || !(e.claim || e.steps.length || r.facts.some((f) => f.step && f.id && e.facts.includes(f.id)))) return false;
    // AI の社員でない人が何をしたかは、記録に無い
    return !e.claim || (r.trace.people.some((p) => p.id === e.actor) && holds(r, { ...e, actor: e.actor! }, e.claim));
  };
}
