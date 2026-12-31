// 人をまたいだ「用件の流れ」を、試行の記録から決まった規則で組み立てる（AI を使わない）。
// 1 人ずつの手の並びでは見えにくい「頼んで、返事まで長く待った」「返事が無い」「同じ用件を何度も・何人にも送った」
// 「同じ仕事を 2 人がした」「問い合わせが 1 人に集まった」を、事実の id を付けた行にして評価役に渡す。
// ここで出すのは目安であって、問題の判定ではない（理由のある待ちや、分担どおりの仕事も同じ形になる）。
import type { Exposure, Production, Source, WorkTrace } from "./trace.ts";
import { clean, DISTINCT_CHARS, prose } from "./trace-input.ts";
import { formatClock } from "./schema.ts";

/** 返事までがこれ以上かかった依頼は、目安に挙げる（仮想の分）。 */
export const SLOW_REPLY_MIN = 30;
const MIN_MS = 60_000;
const BODY_CHARS = 400;
const DOC_CHARS = 1200;
/** 別々に書いた文を、似た中身とみなす重なり。 */
const SIMILAR_DOC = 0.35;

export interface Person {
  id: string;
  name: string;
  /** Workstation のメールアドレス。 */
  mail?: string;
}

export interface FlowMessage {
  /** 根拠に使う事実の id（mail_sent・say・アプリへの保存）。 */
  id: string;
  /** アプリへの記入なら、書いた手・場所・消した文。宛先の無い記入もある（to が空）。 */
  record?: { step?: number; object: string; field?: string; removed?: string };
  t: number;
  tc: string;
  via: string;
  unknown?: boolean;
  uncertainReply?: boolean;
  /** 人の id。世界の外の人はメールアドレス。 */
  from: string;
  to: string[];
  subject?: string;
  body: string;
  /** 依頼か問いの形をしている。 */
  asks: boolean;
  /** 宛先の人がそのメールを開いた時刻。 */
  read: { by: string; tc: string }[];
  /** 件名の一致、または提示直後の応答で裏付けた返事。宛先の無い記入では、それを見た別の人が同じ所に次に書いたもの。 */
  reply?: { id: string; by: string; after_min: number };
}

export interface FlowSignal {
  kind: "not_seen" | "copy" | "slow_reply" | "no_reply" | "resent" | "asked_around" | "round_trips" | "asked_one_person" | "same_file" | "similar_work" | "answered_twice";
  text: string;
  facts: string[];
  people: string[];
}

/** 人が読み書きしたファイルと、アプリの画面。 */
export interface FileTouch {
  path: string;
  kind: "file" | "app";
  /** 読み書きした人と手。 */
  touches: { actor: string; op: "read" | "write"; tc: string; fact?: string }[];
  /** 読んだか書いた中身の先頭（文書の決まりを見るため）。 */
  content?: string;
}

/** ある人が書いた 1 つの連絡・記入と、それを見た 1 人の相手。 */
export interface Handoff {
  production: string;
  to: string;
  wrote: Source;
  /** 相手がそれを見た時（時刻順）。 */
  saw: Exposure[];
}

export interface WorkFlow {
  people: Person[];
  handoffs: Handoff[];
  messages: FlowMessage[];
  signals: FlowSignal[];
  files: FileTouch[];
}

const ASKS = /[?？]|ください|下さい|お願い|おねがい|教えて|でしょうか|ですか|ますか|ませんか|くれる|くれない|もらえ|いただけ/;

const oneLine = (s: string, n: number) => {
  const x = s.replace(/\s+/g, " ").trim();
  return x.length > n ? `${x.slice(0, n)}…` : x;
};

const hhmm = (tc: string) => tc.slice(0, 5);

/** 件名の返信・転送の印と飾りを落とす（同じ用件かを見るため）。 */
export function topicOf(subject: string): string {
  return subject.replace(/^(\s*(re|fw|fwd|返信|転送)\s*[:：]\s*)+/i, "").replace(/【[^】]*】/g, "").trim();
}

const topicKey = (s: string) => topicOf(s).normalize("NFKC").replace(/\s/g, "");

/** 文字の 2 つ組の重なり（0〜1）。言い回しを少し変えた送り直しや、同じ仕事の成果物を見つける。 */
export function similarity(a: string, b: string): number {
  const grams = (s: string) => {
    const x = s.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
    const out = new Set<string>();
    for (let i = 0; i + 1 < x.length; i++) out.add(x.slice(i, i + 2));
    return out;
  };
  const x = grams(a);
  const y = grams(b);
  if (!x.size || !y.size) return 0;
  let n = 0;
  for (const g of x) if (y.has(g)) n++;
  return n / (x.size + y.size - n);
}

function handoffsOf(trace: WorkTrace): Handoff[] {
  const out = new Map<string, Handoff>();
  for (const l of trace.links) {
    if (l.kind !== "handoff" || l.strength !== "strong") continue;
    const p = trace.productions.find(p => p.id === l.production)!, e = trace.exposures.find(e => e.id === l.exposure)!;
    const key = JSON.stringify([p.id, e.actor]);
    const h = out.get(key) ?? { production: p.id, to: e.actor, wrote: p.source, saw: [] };
    h.saw.push(e);
    out.set(key, h);
  }
  return [...out.values()];
}

/** 根拠の事実と手が、書いた側と見た側の両方に触れている受け渡し。 */
export function handoffsCited(handoffs: Handoff[], cited: { facts: string[]; steps: number[] }): Handoff[] {
  const touches = (s: Source) => (s.step !== undefined && cited.steps.includes(s.step)) || s.facts.some(id => cited.facts.includes(id));
  return handoffs.filter(h => touches(h.wrote) && h.saw.some(e => touches(e.source)));
}

function messagesOf(trace: WorkTrace, handoffs: Handoff[]): FlowMessage[] {
  const out: FlowMessage[] = [];
  const seen = new Map<FlowMessage, Exposure[]>();
  for (const p of trace.productions) {
    const app = p.place.kind === "app";
    if (p.status !== "committed" || !(p.to?.length || app)) continue;
    const from = p.from ?? p.actor;
    if (!from) continue;
    // 人ごとに、初めて見た時だけを書く。
    const first = handoffs.filter(h => h.production === p.id).map(h => h.saw[0]);
    const read = first.map(e => ({ by: e.actor, tc: formatClock(e.t) }));
    const unknown = trace.expectations.some(x => x.production === p.id && trace.deliveries.some(d => d.expectation === x.id && d.result === "unknown"));
    const m: FlowMessage = { id: (app ? p.source.facts.at(-1) : p.source.facts[0])!, t: p.t, tc: p.tc ?? formatClock(p.t), via: p.place.kind, from, to: p.to ?? [], subject: p.subject,
      body: p.text, asks: ASKS.test([p.subject, p.text].join(" ")), read, unknown };
    if (app) m.record = { step: p.source.step, object: p.place.object, field: p.place.field, removed: p.before && "value" in p.before ? p.before.value : undefined };
    out.push(m);
    seen.set(m, first);
  }
  for (const [i, m] of out.entries()) {
    if (m.record) {
      const r = out.slice(i + 1).find(x => x.record?.object === m.record!.object && seen.get(m)!.some(e => e.actor === x.from && e.t <= x.t));
      if (r) m.reply = { id: r.id, by: r.from, after_min: Math.round((r.t - m.t) / MIN_MS) };
      if (r || !m.to.length) continue;
    }
    const back = out.slice(i + 1).filter(x => m.to.includes(x.from) && x.from !== m.from && x.to.includes(m.from));
    if (!m.subject) {
      const next = out[i + 1];
      if (next && !next.subject && m.read.some(r => r.by === next.from) && back[0] === next)
        m.reply = { id: next.id, by: next.from, after_min: Math.round((next.t - m.t) / MIN_MS) };
      else if (back.length) m.uncertainReply = true;
      continue;
    }
    const topic = topicKey(m.subject);
    const r = back.find(x => topic && x.subject && topicKey(x.subject) === topic);
    // 件名を変えて返した可能性が残る。別件を返事と断定せず、返事なしにも数えない。
    if (!r && back.length) m.uncertainReply = true;
    if (r) m.reply = { id: r.id, by: r.from, after_min: Math.round((r.t - m.t) / MIN_MS) };
  }
  return out;
}

function filesOf(trace: WorkTrace): FileTouch[] {
  const files = new Map<string, FileTouch>();
  // 人が書いた文は「用件の流れ」に出る。画面の本文には、もとから書いてあったことだけを残す。
  const written = trace.productions.filter(p => p.place.kind === "app" && p.status === "committed").flatMap(p => p.text.split("\n").map(clean)).filter(Boolean);
  const byPerson = (l: string) => written.some(w => w.includes(l) || (w.length >= DISTINCT_CHARS && l.includes(w)));
  const lines = new Map<string, Set<string>>();
  for (const entry of [...trace.productions, ...trace.exposures].sort((a, b) => a.order - b.order)) {
    const { kind, object: path } = entry.place;
    if ((kind !== "file" && kind !== "app") || !entry.actor) continue;
    const op = "status" in entry ? "write" : "read";
    if (op === "write" && (entry as WorkTrace["productions"][number]).status !== "committed") continue;
    const f: FileTouch = files.get(path) ?? { path, kind, touches: [] };
    files.set(path, f);
    // 同じ画面を開いたままの手は、1 度の閲覧。
    if (kind === "file" || op === "write" || !f.touches.some(x => x.actor === entry.actor))
      f.touches.push({ actor: entry.actor, op, tc: formatClock(entry.t), fact: entry.source.facts.at(kind === "app" ? -1 : 0) });
    if (kind === "file") {
      if (entry.text) f.content = entry.text.slice(0, DOC_CHARS);
    } else if (op === "read") {
      const shown = lines.get(path) ?? new Set<string>();
      lines.set(path, shown);
      for (const l of prose(entry.text)) if (!byPerson(clean(l))) shown.add(l);
      f.content = [...shown].join(" / ").slice(0, DOC_CHARS);
    }
  }
  // 1 人しか開いていない画面にも、ほかの人が守る決まりが書いてあることがある。
  return [...files.values()].filter(f => f.kind === "file" || new Set(f.touches.map(t => t.actor)).size > 1 || f.content);
}

function signalsOf(input: WorkTrace, all: FlowMessage[], files: FileTouch[]): FlowSignal[] {
  const messages = all.filter(m => m.to.length), records = all.filter(m => m.record);
  const out: FlowSignal[] = [];
  const ids = new Set(input.people.map((p) => p.id));
  const name = (id: string) => input.people.find((p) => p.id === id)?.name ?? id;
  const end = input.until;
  const textOf = (m: FlowMessage) => `${m.subject ? topicOf(m.subject) : ""} ${m.body}`;
  const meanwhile = (actor: string, from: number, to: number) => {
    const mine = input.actions.filter((s) => s.actor === actor && s.t > from && s.t < to);
    return `その間の${name(actor)}の手 ${mine.length}（うち待ち ${mine.filter((s) => s.wait).length}）`;
  };

  // 依頼の返事。一斉のお知らせ（宛先 3 人以上）は、返事を求めるものと扱わない
  for (const m of all) {
    if (!m.asks || m.to.length > 2) continue;
    const to = m.to.filter((x) => ids.has(x) && x !== m.from);
    if (!to.length && !m.record) continue;
    if (m.reply && m.reply.after_min >= SLOW_REPLY_MIN) {
      out.push({ kind: "slow_reply", facts: [m.id, m.reply.id], people: [m.from, m.reply.by], text: `${name(m.from)}の用件（${m.id}）に${name(m.reply.by)}が返したのは ${m.reply.after_min} 分後（${m.reply.id}）。${ids.has(m.from) ? meanwhile(m.from, m.t, m.t + m.reply.after_min * MIN_MS) : ""}` });
    } else if (!m.reply && !m.unknown && !m.uncertainReply && end - m.t >= SLOW_REPLY_MIN * MIN_MS && ids.has(m.from) &&
      input.expectations.some(x => x.source.facts.includes(m.id))) {
      out.push({ kind: "no_reply", facts: [m.id], people: [m.from, ...to], text: `${name(m.from)}→${to.map(name).join("・")} の用件（${m.id}）に返事が無いまま、記録の終わりまで ${Math.round((end - m.t) / MIN_MS)} 分` });
    }
  }

  // 同じ人が似た内容をもう一度送った（催促・出し直し）／別の人にも聞いて回った
  const used = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!ids.has(m.from) || used.has(m.id)) continue;
    const like = messages.slice(i + 1).filter((x) => !used.has(x.id) && x.from === m.from && similarity(x.body, m.body) >= 0.3);
    if (!like.length) continue;
    for (const x of like) used.add(x.id);
    const sent = [m, ...like];
    const targets = [...new Set(sent.flatMap((x) => x.to))];
    const same = like.every((x) => x.to.some((t) => m.to.includes(t)));
    out.push({
      kind: same ? "resent" : "asked_around",
      facts: sent.map((x) => x.id),
      people: [m.from, ...targets],
      text: same ? `${name(m.from)}が${m.to.map(name).join("・")}へ似た内容を ${sent.length} 回送った（${sent.map((x) => `${x.id} ${hhmm(x.tc)}`).join(" / ")}）` : `${name(m.from)}が似た内容を ${targets.map(name).join("・")} に送った（${sent.map((x) => x.id).join(" / ")}）`,
    });
  }

  // 同じ相手との同じ件のやり取りが何度も往復した
  const threads = new Map<string, FlowMessage[]>();
  for (const m of messages) {
    if (m.to.length !== 1 || !m.subject) continue;
    const key = `${[m.from, m.to[0]].sort().join("|")}|${topicKey(m.subject)}`;
    threads.set(key, [...(threads.get(key) ?? []), m]);
  }
  for (const [key, ms] of threads) {
    const turns = ms.filter((m, i) => i === 0 || ms[i - 1].from !== m.from).length;
    if (turns < 3) continue;
    const [a, b, topic] = key.split("|");
    out.push({ kind: "round_trips", facts: ms.map((m) => m.id), people: [a, b], text: `「${topic}」が ${name(a)}と${name(b)}の間で ${turns} 回行き来した（${ms.map((m) => m.id).join(" / ")}）` });
  }

  // 問い合わせが 1 人に集まった
  for (const p of input.people) {
    const asked = messages.filter((m) => m.asks && m.to.length === 1 && m.to[0] === p.id && ids.has(m.from) && m.from !== p.id);
    const askers = [...new Set(asked.map((m) => m.from))];
    if (askers.length < 2) continue;
    out.push({ kind: "asked_one_person", facts: asked.map((m) => m.id), people: [p.id, ...askers], text: `${p.name}への依頼・問いが ${asked.length} 件（差出人 ${askers.map(name).join("・")}。${asked.map((m) => m.id).join(" / ")}）` });
  }

  // 同じファイルを 2 人以上が書いた
  for (const f of files) {
    if (f.kind !== "file") continue;
    const writes = f.touches.filter((t) => t.op === "write");
    const writers = [...new Set(writes.map((t) => t.actor))];
    if (writers.length < 2) continue;
    out.push({ kind: "same_file", facts: writes.flatMap((t) => (t.fact ? [t.fact] : [])), people: writers, text: `${f.path} を ${writers.map(name).join("・")} が書いた（${writes.map((t) => `${name(t.actor)} ${hhmm(t.tc)}`).join(" / ")}）` });
  }

  // 別々の人が、同じ相手に似た内容を送った／似た中身のファイルを別々に作った
  const seenPair = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    for (let j = i + 1; j < messages.length; j++) {
      const a = messages[i];
      const b = messages[j];
      if (a.from === b.from || !ids.has(a.from) || !ids.has(b.from)) continue;
      const common = a.to.filter((t) => b.to.includes(t) && t !== a.from && t !== b.from);
      if (!common.length || similarity(textOf(a), textOf(b)) < 0.2) continue;
      const key = `${a.from}|${b.from}|${common.join(",")}`;
      if (seenPair.has(key)) continue;
      seenPair.add(key);
      out.push({ kind: "similar_work", facts: [a.id, b.id], people: [a.from, b.from], text: `${name(a.from)}と${name(b.from)}が、別々に ${common.map(name).join("・")} へ似た内容を送った（${a.id} ${hhmm(a.tc)} / ${b.id} ${hhmm(b.tc)}）` });
    }
  }
  // 別々の人が、アプリに似た中身を記入した
  for (const [i, b] of records.entries()) {
    const a = records.slice(0, i).findLast(x => x.from !== b.from && similarity(x.body, b.body) >= SIMILAR_DOC);
    if (!a) continue;
    out.push({ kind: "similar_work", facts: [a.id, b.id], people: [a.from, b.from], text: `${name(a.from)}と${name(b.from)}が、似た中身を記入した（${a.id} ${hhmm(a.tc)} / ${b.id} ${hhmm(b.tc)}）` });
  }
  const written = files.filter((f) => f.kind === "file" && f.content && f.touches.some((t) => t.op === "write"));
  for (let i = 0; i < written.length; i++) {
    for (let j = i + 1; j < written.length; j++) {
      const [a, b] = [written[i], written[j]];
      const wa = a.touches.find((t) => t.op === "write")!;
      const wb = b.touches.find((t) => t.op === "write")!;
      if (wa.actor === wb.actor || similarity(a.content!, b.content!) < SIMILAR_DOC) continue;
      out.push({ kind: "similar_work", facts: [wa.fact, wb.fact].filter((x): x is string => !!x), people: [wa.actor, wb.actor], text: `中身の似たファイルを別々に作った: ${a.path}（${name(wa.actor)}）と ${b.path}（${name(wb.actor)}）` });
    }
  }

  // 2 人以上に届いた用件（同じメール、または同じ件名）に、それぞれが返した
  const incoming = messages.filter((m) => m.subject && !ids.has(m.from));
  const groups = new Map<string, FlowMessage[]>();
  for (const m of incoming) {
    const key = `${m.from}|${topicKey(m.subject ?? "")}`;
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  for (const [key, ms] of groups) {
    const receivers = new Set(ms.flatMap((m) => m.to));
    const [sender, topic] = key.split("|");
    const replies = messages.filter(x => receivers.has(x.from) && x.to.includes(sender) && x.t > ms[0].t &&
      x.subject && topicKey(x.subject) === topic);
    const repliers = [...new Set(replies.map((x) => x.from))];
    if (repliers.length < 2) continue;
    out.push({ kind: "answered_twice", facts: [...ms.map((m) => m.id), ...replies.map((x) => x.id)], people: repliers, text: `${sender} からの「${topic}」に、${repliers.map(name).join("・")} がそれぞれ返した（${replies.map((x) => x.id).join(" / ")}）` });
  }
  return out;
}

export function buildWorkFlow(input: WorkTrace): WorkFlow {
  const handoffs = handoffsOf(input);
  const messages = messagesOf(input, handoffs);
  const files = filesOf(input);
  const signals = signalsOf(input, messages, files);
  for (const p of input.productions) {
    if (p.status !== "committed") continue;
    if (p.copyOf && !input.copies.some(c => c.written === p.id)) {
      const original = input.productions.find(x => x.id === p.copyOf)!;
      const facts = [...original.source.facts, ...p.source.facts];
      signals.push({ kind: "copy", facts, people: p.actor ? [p.actor] : [],
        text: `${original.place.object} を ${p.place.object} に複製（${facts.join(" ")}）` });
    }
  }
  for (const d of input.deliveries) {
    if (d.result !== "not_seen") continue;
    const x = input.expectations.find(x => x.id === d.expectation)!;
    const p = input.productions.find(p => p.id === x.production)!;
    signals.push({ kind: "not_seen", facts: p.source.facts, people: [p.actor, x.to].filter((x): x is string => !!x),
      text: `${x.to} 宛て（${x.basis}、${p.source.facts.join(" ")}）は ${formatClock(d.until)} まで提示なし` });
  }
  for (const c of input.copies) {
    const e = input.exposures.find(e => e.id === c.seen)!;
    const p = input.productions.find(p => p.id === c.written)!;
    const facts = [...e.source.facts, ...p.source.facts];
    signals.push({ kind: "copy", facts, people: [e.actor], text: `${e.actor} が ${e.place.object} から ${p.place.object} へ ${c.match.by === "file_copy" ? "複製" : `${c.chars} 字を転記`}（${facts.join(" ")}）` });
  }
  return { people: input.people, handoffs, messages, files, signals };
}

/** 開かずに終わったと言える連絡か。返事をしていれば、開いていなくても中身は届いている。 */
export function unopened(trace: WorkTrace, flow: WorkFlow, p: Production): boolean {
  const m = flow.messages.find((x) => p.source.facts.includes(x.id));
  return !m?.reply && !m?.uncertainReply && trace.deliveries.some((d) => d.result === "not_seen" && trace.expectations.some((x) => x.id === d.expectation && x.production === p.id));
}

/** 2 人以上が関わるやり取りがある（人をまたいだ流れを見る意味がある）。 */
export function hasExchange(flow: WorkFlow): boolean {
  return flow.signals.length > 0 || flow.messages.length > 0 || flow.files.some((f) => f.kind === "file" && new Set(f.touches.map((t) => t.actor)).size > 1);
}

/** 評価役に渡す形の文字にする。 */
export function renderWorkFlow(flow: WorkFlow): string {
  const name = (id: string) => flow.people.find((p) => p.id === id)?.name ?? id;
  const L: string[] = ["## 人をまたいだ用件の流れ（先頭は事実の id。時刻順）"];
  for (const m of flow.messages) {
    const r = m.record;
    const read = m.read.map((x) => `${name(x.by)}が${r ? "見た" : "開いた"} ${hhmm(x.tc)}`);
    if (m.unknown) read.push("到達不明（課題にしない）");
    if (m.reply) read.push(`次の${r ? "記入" : "返し"} ${m.reply.id}（${r ? name(m.reply.by) + "、" : ""}+${m.reply.after_min} 分）`);
    if (r?.removed) read.push(`消した文「${oneLine(r.removed, BODY_CHARS)}」`);
    const way = r ? `アプリに記入${r.step ? `（手 ${r.step}）` : ""} ${r.object}${r.field ? ` の「${r.field}」` : ""}` : m.via === "mail" ? `メール「${m.subject}」` : "声";
    L.push(`- ${m.id} ${hhmm(m.tc)} ${name(m.from)}${m.to.length ? "→" + m.to.map(name).join("・") : ""} ${way}: ${oneLine(m.body, BODY_CHARS)}${read.length ? " ／ " + read.join("、") : ""}`);
  }
  L.push("到達不明は課題にしない。未提示・転記・似た作業は、実際の手戻り、停滞、重複などの影響と根拠を確認する。");
  L.push("", "## 規則で見つけた目安（問題とは限らない。理由のある待ちや分担どおりの仕事も同じ形になる）");
  for (const s of flow.signals) L.push(`- ${s.text}`);
  if (!flow.signals.length) L.push("- （なし）");
  if (flow.files.length) {
    L.push("", "## 読み書きしたファイルと画面（画面の中身は、もとから書いてあった文）");
    for (const f of flow.files) {
      L.push(`- ${f.path}: ${f.touches.map((t) => `${name(t.actor)}が${t.op === "read" ? "読んだ" : "書いた"} ${hhmm(t.tc)}${t.fact ? `（${t.fact}）` : ""}`).join("、")}`);
      if (f.content) L.push(`  中身: ${oneLine(f.content, DOC_CHARS)}`);
    }
  }
  return L.join("\n");
}
