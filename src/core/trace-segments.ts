import type { Action } from "./actions.ts";
import { addPace, noPace } from "./pace.ts";
import type { ActorStepRecord } from "./records.ts";
import type { Production, Segment, Span, WorkTrace } from "./trace.ts";
import type { TraceInput } from "./trace-input.ts";
import { topicOf } from "./work-flow.ts";

const MIN = 60_000;
/** 件名の中の、物を指す語。漢字かカタカナの続き、英数字の番号。 */
const WORD = /[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*|[\p{Script=Han}々]{2,}|[\p{Script=Katakana}ー]{2,}/gu;
/** これだけ手が空けば、続けて当たったとはみなさない（休みとみなす長さと同じ）。 */
export const BREAK_MIN = 10;

/** 手を用件ごとに集める。用件は、開いた連絡・文書の名前・返信の件名で決める。 */
export function segments(trace: WorkTrace, input: TraceInput) {
  const { people, cases } = trace;
  const works = input.facts.filter((f) => f.type === "work_time");
  const messages = trace.productions.filter((p) => (p.place.kind === "mail" || p.place.kind === "voice") && p.to?.length);
  const text = (key: string) => cases.find((c) => c.key === key)?.messages.map((id) => messages.find((m) => m.id === id)!).map((m) => `${m.subject ?? ""}\n${m.text}`).join("\n") ?? "";
  const caseOf = new Map<string, string>(); // 連絡 → 用件
  const stepCase = new Map<number, string | null>();
  const outputs = new Map<string, Set<string>>();
  const made = new Set<string>(); // だれかがもう書いた文書

  /** 外から来た連絡は、それ自体が用件。社員が送った連絡は、送った人がそのとき当たっていた用件の続き。 */
  const open = (m: Production): string => {
    let key = caseOf.get(m.id);
    if (key) return key;
    const inside = m.source.step === undefined ? undefined : stepCase.get(m.source.step);
    if (inside) key = inside;
    else {
      const nameOf = (x: Production) => [x.from ?? x.actor ?? "", x.subject || x.text].join("\n");
      const same = messages.filter((x) => x.source.step === undefined && x.t <= m.t && nameOf(x) === nameOf(m)).indexOf(m);
      key = same > 0 ? `${nameOf(m)}\n${same}` : nameOf(m);
    }
    caseOf.set(m.id, key);
    const known = cases.find((c) => c.key === key);
    if (known) known.messages.push(m.id);
    else cases.push({ key, title: m.subject || m.text.slice(0, 30), messages: [m.id] });
    return key;
  };
  /** その用件の連絡が、文書の名前を挙げているか（前の依頼で作った文書の作り直しを頼むときなど）。別のフォルダーの同じ名前の文書は除く。 */
  const mentions = (key: string | null, path: string) => {
    if (!key) return false;
    const stem = path.split("/").pop()!.replace(/\.[^.]+$/, "");
    const said = text(key);
    return said.includes(path) || (stem.length > 1 && said.replace(/[~\w.-]*\/[^\s、。「」（）()]+/g, " ").includes(stem));
  };
  /** 文が、書類や画面の場所を言っているか。日付の「12/30」は場所ではない。 */
  const PLACE = /(?<!\d)\/[^\s、。「」（）()]|\/[^\s\d、。「」（）()]/;
  /** その文が、書類の入っているフォルダーを、フォルダーとして挙げているか（中の別の書類の場所は除く）。 */
  const inFolder = (said: string, path: string) => {
    const dir = path.slice(0, path.lastIndexOf("/") + 1);
    return dir.length > 1 && said.split(dir).slice(1).some((rest) => !rest || /^[\s、。「」（）()]/.test(rest));
  };
  /** 何かを読んで、そのまま今の用件の連絡に返事をしたか。前の仕事で使った書類でも、返事のために読み直したもの。 */
  const answering = (key: string | null, next: ActorStepRecord[]) => {
    const then = next.find((s) => (s.action as Action | null)?.type !== "read_file")?.action as Action | null | undefined;
    return key !== null && then?.type === "send_mail" && topicOf(then.subject) === topicOf(cases.find((c) => c.key === key)!.title);
  };
  /** 「確認する」のように、することを言う語。どの用件にも出てくるので、物の名前と扱わない。 */
  const said = messages.map((m) => m.text).join(" ").normalize("NFKC");
  const isAct = (w: string) => ["", "を"].some((o) => ["し", "する", "すれ", "いたし", "致し", "お願い", "ください", "下さい"].some((v) => said.includes(w + o + v)));
  /** 件名が挙げている物（人・会社の名前、番号、仕事の名前）が、知っている用件のうち 1 つの初めの連絡にだけ出てくれば、その用件。今の用件にだけ出てくる物も挙げていれば、今の用件のまま。 */
  const named = (subject: string, known: string[], current: string | null) => {
    const words = [...new Set(subject.normalize("NFKC").match(WORD) ?? [])].map((w) => w.replace(/[様氏殿]$/, "")).filter((w) => w.length > 1 && !isAct(w) && !/^\d{1,3}$/.test(w));
    const first = known.map((key) => {
      const m = messages.find((x) => x.id === cases.find((c) => c.key === key)!.messages[0])!;
      const by = m.from ?? m.actor;
      return { key, said: [people.find((p) => p.id === by)?.name ?? by, m.subject, m.text].join("\n").normalize("NFKC") };
    });
    const only = (ws: string[]) => ws.flatMap((w) => { const of = first.filter((x) => x.said.includes(w)); return of.length === 1 ? of[0].key : []; });
    const [codes, all] = [only(words.filter((w) => /\d/.test(w))), only(words)]; // 番号は名前より確か
    const count = (key: string | null) => (codes.length ? codes : all).filter((k) => k === key).length;
    const best = known.toSorted((x, y) => count(y) - count(x));
    if (count(current)) return current!;
    return best.length && count(best[0]) > (best[1] ? count(best[1]) : 0) ? best[0] : undefined;
  };
  const segmentOf = (actor: string, key: string | null): Segment => {
    let seg = trace.segments.find((x) => x.actor === actor && x.case === key);
    if (!seg) trace.segments.push((seg = { id: "s" + trace.segments.length, actor, case: key, steps: [], spans: [], demand: { pace: noPace(), wait: 0, away: 0, returns: 0 } }));
    return seg;
  };
  const state = new Map(people.map((p) => [p.id, { current: null as string | null, known: [] as string[], met: new Set<string>(), touched: new Set<string>(), last: undefined as Span | undefined, waited: 0, next: input.steps.filter((s) => s.actor === p.id) }]));

  const assign = (s: ActorStepRecord, began: number): number | undefined => {
    const st = state.get(s.actor)!;
    const a = s.action as Action | null;
    let arrived: number | undefined;
    const meet = (m: Production) => {
      const key = open(m);
      if (!st.met.has(m.id)) {
        st.met.add(m.id);
        arrived = Math.max(arrived ?? 0, m.t);
        if (!st.known.includes(key)) st.known.push(key);
      }
      return key;
    };
    // 声は、聞こえた時に当たっている
    for (const m of messages) if (m.place.kind === "voice" && m.t <= began && m.to!.includes(s.actor) && !st.met.has(m.id)) st.current = meet(m);
    const names = (path: string, making = false) => {
      const base = path.split("/").pop()!;
      const all = st.known.filter((k) => text(k).includes(path));
      // 初めて触る文書は、パスを丸ごと挙げた用件のもの。もう触った文書は、名前だけでも今の用件が挙げていれば今の用件（作り直し）
      // まだ無い文書をいくつもの用件が挙げていれば、初めに頼んだ用件が作る物で、後の用件はそれを使う
      if (making && all.length > 1 && !st.touched.has(path) && !made.has(path)) return all[0];
      const direct = st.current && text(st.current).includes(path);
      if (direct || (mentions(st.current, path) && (!all.length || st.touched.has(path)))) return st.current;
      const loose = all.length ? all : st.known.filter((k) => base.length > 3 && text(k).includes(base));
      // 物の名前がどの用件にも無く、今の用件が書類の場所を 1 つも言っていなければ、置き場のフォルダーを言っている用件のもの
      if (!loose.length && st.current && !PLACE.test(text(st.current))) return st.known.findLast((k) => inFolder(text(k), path)) ?? st.current;
      return !loose.length || (st.current && loose.includes(st.current)) ? st.current : loose.at(-1)!;
    };
    const write = a?.type === "write_file" ? a.path : a?.type === "copy_file" || a?.type === "move_file" ? a.dst : undefined;
    if (a?.type === "read_mail") {
      const m = messages.find((x) => x.place.kind === "mail" && x.place.object === a.id);
      if (m) st.current = meet(m);
    } else if (write) {
      const before = st.known.find((k) => k !== st.current && outputs.get(k)?.has(write));
      const at = names(write, true);
      st.current = at === st.current && before && !mentions(st.current, write) ? before : at;
      if (st.current) outputs.set(st.current, (outputs.get(st.current) ?? new Set()).add(write));
    } else if (a?.type === "read_file") st.current = answering(st.current, st.next) ? st.current : names(a.path);
    else if (a?.type === "send_mail") {
      const topic = topicOf(a.subject);
      const to = [a.to].flat().map((x) => people.find((p) => p.mail === x || p.id === x)?.id ?? x);
      // 同じ件名のやり取りは、初めの連絡だけでなく、途中で社員が付けた件名でも続く
      const same = st.known.filter((k) => cases.find((c) => c.key === k)!.messages.some((id) => topicOf(messages.find((m) => m.id === id)!.subject ?? "") === topic));
      const from = [...st.met].map((id) => messages.find((m) => m.id === id)!).filter((m) => to.includes(m.from ?? m.actor ?? "")).map((m) => caseOf.get(m.id)!);
      // 件名の後ろに言葉を足した返事（「〜（確認の結果）」）は、元の件名の続き
      const within = st.known.filter((k) => topicOf(cases.find((c) => c.key === k)!.title).length >= 4 && topic.startsWith(topicOf(cases.find((c) => c.key === k)!.title)));
      st.current = same.at(-1) ?? within.at(-1) ?? named(a.subject, st.known, st.current) ?? ((st.current && from.includes(st.current)) || !from.length ? st.current : from.at(-1)!);
    }
    // 声には件名が無いので、話した中の物の名前と番号で見る
    else if (a?.type === "say") st.current = named(a.text, st.known, st.current) ?? st.current;
    if (write) made.add(write);
    if (write || a?.type === "read_file") st.touched.add(write ?? (a as { path: string }).path);
    stepCase.set(s.step, st.current);
    return arrived;
  };

  const previous = new Map<string, Segment>();
  for (const s of input.steps) {
    const st = state.get(s.actor);
    if (!st) continue;
    const began = s.began ?? s.t;
    const arrived = assign(s, began);
    const seg = segmentOf(s.actor, st.current);
    if (seg.steps.length && previous.get(s.actor) !== seg) seg.demand.returns++;
    previous.set(s.actor, seg);
    seg.steps.push(s.step);
    st.next.shift();
    const type = (s.action as Action | null)?.type;
    if (!type || !s.pace) continue;
    seg.demand.pace = addPace(seg.demand.pace, s.pace);
    if (type === "wait" || type === "finish") {
      // 待つ間に重なる、結果を読む時間だけを数える
      if (st.last) st.last.pace = addPace(st.last.pace, s.pace);
      if (type === "wait") {
        const ms = (st.next[0] ? st.next[0].began ?? st.next[0].t : trace.until) - s.t;
        seg.demand.wait += ms;
        st.waited += ms;
      }
      continue;
    }
    let v = seg.spans.at(-1);
    if (!v || v !== st.last || began - v.to >= BREAK_MIN * MIN) {
      v = { from: began, to: s.t, pace: noPace(), work: [], waited: arrived === undefined ? st.waited : 0 };
      seg.spans.push(v);
    }
    st.last = v;
    st.waited = 0;
    v.to = s.t;
    v.pace = addPace(v.pace, s.pace);
    if (arrived !== undefined) v.arrived = Math.max(v.arrived ?? 0, arrived);
    for (const f of works) if (f.t === s.t && f.actor === s.actor) {
      for (const id of (f.people as string[] | undefined) ?? [s.actor]) {
        const other = state.get(id);
        if (!other) continue;
        const own = segmentOf(id, st.current);
        let at = v;
        if (id !== s.actor) {
          const from = Math.max(f.t, other.last?.to ?? 0);
          own.spans.push((at = { from, to: from, pace: noPace(), work: [], waited: 0, arrived: f.t }));
          other.last = at;
        }
        const min = Number(f.minutes);
        at.work.push({ name: String(f.name), min });
        at.to = Math.max(at.to, f.t) + min * MIN;
        own.demand.away += min * MIN;
      }
    }
  }
  // 開かれなかった連絡も、受け取った人には残っている
  for (const m of messages) open(m);
}
