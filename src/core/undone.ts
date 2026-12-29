// 評価役が名指しした「しなかったこと」（開かなかった・送らなかった）を、記録で確かめて文にする。確かめられないものは言わない。
import type { TrialRecord } from "./issue-finds.ts";
import { personOf } from "./names.ts";
import type { Undone } from "./shows.ts";
import type { Exposure, Place, Production } from "./trace.ts";

type Entry = Pick<Exposure, "place" | "order" | "t" | "text">;
type When = { t: number; order: number };
const before = (a: When, b: When) => a.t < b.t || (a.t === b.t && a.order < b.order);
const clean = (s: string) => s.normalize("NFKC").replace(/[\s\p{P}\p{S}]/gu, "");
const isDoc = (p: Place) => p.kind === "file" || p.kind === "mail";
const tail = (path: string) => path.split("/").pop()!;

/** 開かなかったと言う物。名前から 1 つに決まる書類かメールか、事実が指す物。書いた記録も見た記録も無い書類は、その場所が書いてある所から取る。 */
export function openable(r: TrialRecord, things: Entry[], name: string, cited: Entry[]): Entry | undefined {
  const docs = things.filter((e) => isDoc(e.place)), cites = cited.filter((e) => isDoc(e.place)), key = name.trim();
  if (!key) return cites[0];
  const exact = docs.filter((e) => e.place.object === key);
  const named = exact.length ? exact : docs.filter((e) => (e.place.kind === "file" && tail(e.place.object) === tail(key)) || r.title(e.place) === key);
  if (named.length) return new Set(named.map((e) => e.place.object)).size === 1 ? named[0] : cites.find((e) => named.some((x) => x.place.object === e.place.object));
  const told = /\/.*\.\w{1,5}$/.test(key) ? things.find((e) => e.text.includes(key)) : undefined;
  return told && { place: { kind: "file", object: key }, order: told.order, t: told.t, text: "" };
}

/** しなかったことの文。place は開かなかった物、until はその前にしなかったと言う物、told は言葉がほかの引用にあるか。 */
export function undoneIn(r: TrialRecord, u: Undone, place: Place, until: Production | undefined, told: (word: string) => boolean): string | undefined {
  // 職場の外の人が何をしたかは、記録に無い
  const who = personOf(r.people, u.who);
  if (!who || !r.trace.people.some((p) => p.id === who.id)) return;
  const say = u.did === "open" ? notOpened(r, who.id, place) : notSent(r, who.id, u, told);
  const stop = r.facts.find((f) => f.type === "run_finished")?.reason;
  // 終わりまでしていなければそう言い、後でしていれば、その物を書く前にはしていなかったと言う
  return (!stop || ["quiescent", "stop_time"].includes(String(stop)) ? say() : undefined) ?? (until && say(until));
}

/** end までの間にしていなければ文を返す。end が無ければ、記録の終わりまで。 */
type Say = (end?: Production) => string | undefined;

function notOpened(r: TrialRecord, who: string, place: Place): Say {
  const { trace } = r;
  const versions = trace.productions.filter((p) => p.status === "committed" && p.place.kind === place.kind && p.place.object === place.object);
  const ids = new Set(versions.map((p) => p.id));
  const shown = new Set(trace.links.filter((l) => ids.has(l.production)).map((l) => l.exposure));
  // メールは、その人に届いていて、返事も無く、開いたかどうかが記録で分かるものだけ
  const arrived = place.kind !== "mail" || versions.some((p) => p.to?.includes(who) && p.actor !== who
    && !r.flow.messages.some((m) => p.source.facts.includes(m.id) && (m.reply || m.uncertainReply))
    && trace.expectations.some((x) => x.production === p.id && trace.deliveries.some((d) => d.expectation === x.id && d.result !== "unknown")));
  return (end) => {
    if (!isDoc(place) || !arrived || end?.place.object === place.object) return;
    // 自分で書いた物は、書いた後のことだけを見る。終わりまでのことは初めに書いた後の全部、end までのことは直前の版の後
    const mine = versions.filter((p) => p.actor === who && (!end || before(p, end))), own = end ? mine.at(-1) : mine[0];
    const during = (e: When) => (!own || before(own, e)) && (!end || before(e, end));
    if (trace.gaps.some((g) => (!g.actor || g.actor === who) && g.to >= (own?.t ?? 0) && g.from <= (end?.t ?? Infinity))) return;
    if (trace.exposures.some((e) => e.actor === who && during(e) && ((e.place.kind === place.kind && e.place.object === place.object) || ids.has(e.origin ?? "") || shown.has(e.id)))) return;
    // 書いてすぐ仕事が終わったのは、開かなかったうちに入らない
    if (own && !end && ![...trace.productions, ...trace.exposures].some((e) => e.actor === who && e.place.kind !== "observation" && e.place.object !== place.object && during(e))) return;
    const name = r.name(who), title = end && `「${r.title(end.place)}」を書く`;
    if (own) return `${name}は、${own === mine[0] ? "書いた" : "書き直した"}後${title ? `、${title}まで` : ""}に開いていない`;
    return title ? `${name}は、${title}前に開いていない` : `${name}は開いていない`;
  };
}

function notSent(r: TrialRecord, who: string, { to, about }: Undone, told: (word: string) => boolean): Say {
  const is = (id: string, x?: string | null) => !!x && personOf(r.people, x)?.id === id;
  const target = personOf(r.people, to), word = about?.trim();
  return (end) => {
    if (!target || target.id === who) return;
    const name = target.name.replace(/[（(].*$/, "");
    // a から b への連絡。取れていない時間か、誰に届いたか分からない連絡か、相手の名前のある席を離れた仕事があれば、数えられない
    const sent = (a: string, b: string, bName: string) => {
      if (r.trace.gaps.some((g) => (!g.actor || g.actor === a) && g.from <= (end?.t ?? Infinity))) return;
      const all = r.trace.productions.filter((p) => p.status === "committed" && p.to?.length && (is(a, p.actor) || is(a, p.from)) && (!end || before(p, end)));
      if (all.some((p) => p.to!.some((x) => !personOf(r.people, x)))) return;
      if (r.facts.some((f) => f.type === "work_time" && is(a, f.actor) && [bName, b].some((x) => String(f.name).includes(x)))) return;
      return all.filter((p) => p.to!.some((x) => is(b, x)));
    };
    const lacks = (ps?: Production[]) => !!ps && !!word && !!clean(word) && told(word) && ps.every((p) => !clean(`${p.subject ?? ""}\n${p.text}`).includes(clean(word)));
    const got = sent(who, target.id, name);
    if (!got || (got.length && !lacks(got))) return;
    const when = end ? `「${r.title(end.place)}」を書く前に、` : "";
    if (!got.length) return `${when}${r.name(who)}から${name}への連絡が無い`;
    // 相手からの連絡にも無いと確かめられたら、2 人の間に無いと言う（職場の外の人が何を伝えたかは、記録に無いことがある）
    const both = r.trace.people.some((p) => p.id === target.id) && lacks(sent(target.id, who, r.name(who)));
    return `${when}${r.name(who)}${both ? `と${name}の` : `から${name}への`}連絡に「${word}」が無い`;
  };
}
