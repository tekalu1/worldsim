// 人をまたいだ「用件の流れ」を、試行の記録から決まった規則で組み立てる（AI を使わない）。
// 1 人ずつの手の並びでは見えにくい「頼んで、返事まで長く待った」「返事が無い」「同じ用件を何度も・何人にも送った」
// 「同じ仕事を 2 人がした」「問い合わせが 1 人に集まった」を、事実の id を付けた行にして評価役に渡す。
// ここで出すのは目安であって、問題の判定ではない（理由のある待ちや、分担どおりの仕事も同じ形になる）。
import type { ActorStepRecord, FactBase } from "./records.ts";

/** 返事までがこれ以上かかった依頼は、目安に挙げる（仮想の分）。 */
export const SLOW_REPLY_MIN = 30;
const MIN_MS = 60_000;
const BODY_CHARS = 400;
const DOC_CHARS = 1200;

export interface Person {
  id: string;
  name: string;
  /** Workstation のメールアドレス。 */
  mail?: string;
}

export interface FlowMessage {
  /** 根拠に使う事実の id（mail_sent か say）。 */
  id: string;
  t: number;
  tc: string;
  via: "mail" | "say";
  /** 人の id。世界の外の人はメールアドレス。 */
  from: string;
  to: string[];
  subject?: string;
  body: string;
  step?: number;
  /** 依頼か問いの形をしている。 */
  asks: boolean;
  /** 宛先の人がそのメールを開いた時刻。 */
  read: { by: string; tc: string }[];
  /** 宛先の人が、差出人へ次に送ったもの。 */
  reply?: { id: string; by: string; after_min: number };
}

export interface FlowSignal {
  kind: "slow_reply" | "no_reply" | "resent" | "asked_around" | "round_trips" | "asked_one_person" | "same_file" | "similar_work" | "answered_twice";
  text: string;
  facts: string[];
  people: string[];
}

export interface FileTouch {
  path: string;
  /** 読み書きした人と手。 */
  touches: { actor: string; op: "read" | "write"; t: number; tc: string; step?: number; fact?: string }[];
  /** 読んだか書いた中身の先頭（文書の決まりを見るため）。 */
  content?: string;
}

export interface WorkFlow {
  people: Person[];
  messages: FlowMessage[];
  signals: FlowSignal[];
  files: FileTouch[];
}

export interface FlowInput {
  people: Person[];
  facts: FactBase[];
  steps: ActorStepRecord[];
  /** Scenario の出来事（世界の外から届くメールの本文を取るため）。 */
  events?: { id: string; action: { kind: string; [k: string]: unknown } }[];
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

/** 記録から、発言とメールを時系列に並べる。本文は、送った手の操作か、Scenario の出来事から取る。 */
function messagesOf(input: FlowInput): FlowMessage[] {
  const byAddress = new Map(input.people.filter((p) => p.mail).map((p) => [p.mail!.toLowerCase(), p.id]));
  const who = (x: unknown) => byAddress.get(String(x).toLowerCase()) ?? String(x);
  const stepOf = new Map(input.steps.map((s) => [s.step, s]));
  const eventBody = new Map((input.events ?? []).filter((e) => e.action.kind === "mail").map((e) => [`event:${e.id}`, String(e.action.body ?? "")]));
  const out: FlowMessage[] = [];
  const mailIds = new Map<string, FlowMessage>();
  for (const f of input.facts as any[]) {
    if (f.type === "mail_sent") {
      const action = f.step === undefined ? undefined : (stepOf.get(f.step)?.action as { body?: unknown } | undefined);
      const body = String(action?.body ?? eventBody.get(String(f.by)) ?? "");
      const subject = String(f.subject ?? "");
      const m: FlowMessage = { id: f.id, t: f.t, tc: f.tc, via: "mail", from: f.actor ?? who(f.from), to: [f.to ?? []].flat().map(who), subject, body, step: f.step, asks: ASKS.test(`${subject} ${body}`), read: [] };
      out.push(m);
      if (f.mail_id) mailIds.set(String(f.mail_id), m);
    } else if (f.type === "say" && f.actor) {
      const heard: string[] = f.heard_by ?? [];
      // 話しかけた相手が分かれば、その人あて（席にいない相手への声は、ほかの人に聞こえても本人あて）。全員に向けた声は、聞こえた人あて
      const away = !!f.to && !!f.absent?.includes(f.to);
      const to = away || (f.to && heard.includes(f.to)) ? [String(f.to)] : heard;
      if (!to.length) continue;
      const body = `${away ? "（相手は席にいない）" : ""}${String(f.text ?? "")}`;
      out.push({ id: f.id, t: f.t, tc: f.tc, via: "say", from: f.actor, to, body, step: f.step, asks: ASKS.test(body), read: [] });
    }
  }
  // 開いた時刻: read_mail の操作（手の操作の id が、メールの id）
  for (const s of input.steps) {
    const a = s.action as { type?: string; id?: string } | null;
    if (a?.type !== "read_mail") continue;
    const m = mailIds.get(String(a.id));
    if (m && !m.read.some((r) => r.by === s.actor)) m.read.push({ by: s.actor, tc: (s as any).tc ?? "" });
  }
  // 返事: 宛先の人が、差出人へ次に送ったもの。同じ件名のメールがあれば、それを返事とする
  for (let i = 0; i < out.length; i++) {
    const m = out[i];
    const back = out.slice(i + 1).filter((x) => m.to.includes(x.from) && x.from !== m.from && x.to.includes(m.from));
    const same = m.subject ? back.find((x) => x.subject && topicOf(x.subject) === topicOf(m.subject!)) : undefined;
    const r = same ?? back[0];
    if (r) m.reply = { id: r.id, by: r.from, after_min: Math.round((r.t - m.t) / MIN_MS) };
  }
  return out;
}

/** ファイルの読み書き。中身は、書いた手の操作か、読んだ手の結果から取る。 */
function filesOf(input: FlowInput): FileTouch[] {
  const files = new Map<string, FileTouch>();
  const at = (path: string) => {
    let f = files.get(path);
    if (!f) files.set(path, (f = { path, touches: [] }));
    return f;
  };
  const writeFact = new Map((input.facts as any[]).filter((f) => (f.type === "file_created" || f.type === "file_modified") && f.step !== undefined).map((f) => [`${f.step}|${f.path}`, f.id]));
  const actionFact = new Map((input.facts as any[]).filter((f) => f.type === "action_result").map((f) => [f.step, f]));
  for (const s of input.steps) {
    const a = s.action as { type?: string; path?: string; dst?: string; content?: string } | null;
    const res = actionFact.get(s.step);
    if (!a || res?.ok === false) continue;
    const tc = (s as any).tc ?? "";
    if (a.type === "read_file" && a.path) {
      const f = at(a.path);
      f.touches.push({ actor: s.actor, op: "read", t: s.t, tc, step: s.step, fact: res?.id });
      f.content ??= s.result.replace(/^[^\n]*:\n/, "").slice(0, DOC_CHARS);
    } else if ((a.type === "write_file" && a.path) || ((a.type === "copy_file" || a.type === "move_file") && a.dst)) {
      const path = a.path ?? a.dst!;
      const f = at(path);
      f.touches.push({ actor: s.actor, op: "write", t: s.t, tc, step: s.step, fact: writeFact.get(`${s.step}|${path}`) ?? res?.id });
      if (a.content) f.content = a.content.slice(0, DOC_CHARS);
    }
  }
  return [...files.values()];
}

function signalsOf(input: FlowInput, messages: FlowMessage[], files: FileTouch[]): FlowSignal[] {
  const out: FlowSignal[] = [];
  const ids = new Set(input.people.map((p) => p.id));
  const name = (id: string) => input.people.find((p) => p.id === id)?.name ?? id;
  const end = Math.max(0, ...input.facts.map((f) => f.t));
  const textOf = (m: FlowMessage) => `${m.subject ? topicOf(m.subject) : ""} ${m.body}`;
  const meanwhile = (actor: string, from: number, to: number) => {
    const mine = input.steps.filter((s) => s.actor === actor && s.t > from && s.t < to);
    return `その間の${name(actor)}の手 ${mine.length}（うち待ち ${mine.filter((s) => (s.action as { type?: string } | null)?.type === "wait").length}）`;
  };

  // 依頼の返事。一斉のお知らせ（宛先 3 人以上）は、返事を求めるものと扱わない
  for (const m of messages) {
    if (!m.asks || m.to.length > 2) continue;
    const to = m.to.filter((x) => ids.has(x) && x !== m.from);
    if (!to.length) continue;
    if (m.reply && m.reply.after_min >= SLOW_REPLY_MIN) {
      out.push({ kind: "slow_reply", facts: [m.id, m.reply.id], people: [m.from, m.reply.by], text: `${name(m.from)}の用件（${m.id}）に${name(m.reply.by)}が返したのは ${m.reply.after_min} 分後（${m.reply.id}）。${ids.has(m.from) ? meanwhile(m.from, m.t, m.t + m.reply.after_min * MIN_MS) : ""}` });
    } else if (!m.reply && ids.has(m.from)) {
      out.push({ kind: "no_reply", facts: [m.id], people: [m.from, ...to], text: `${name(m.from)}→${to.map(name).join("・")} の用件（${m.id}）に返事が無いまま、記録の終わりまで ${Math.round((end - m.t) / MIN_MS)} 分` });
    }
  }

  // 同じ人が似た内容をもう一度送った（催促・出し直し）／別の人にも聞いて回った
  const used = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!ids.has(m.from) || used.has(m.id)) continue;
    const like = messages.slice(i + 1).filter((x) => x.from === m.from && similarity(textOf(x), textOf(m)) >= 0.3);
    if (!like.length) continue;
    for (const x of like) used.add(x.id);
    const all = [m, ...like];
    const targets = [...new Set(all.flatMap((x) => x.to))];
    const same = like.every((x) => x.to.some((t) => m.to.includes(t)));
    out.push({
      kind: same ? "resent" : "asked_around",
      facts: all.map((x) => x.id),
      people: [m.from, ...targets],
      text: same ? `${name(m.from)}が${m.to.map(name).join("・")}へ似た内容を ${all.length} 回送った（${all.map((x) => `${x.id} ${hhmm(x.tc)}`).join(" / ")}）` : `${name(m.from)}が似た内容を ${targets.map(name).join("・")} に送った（${all.map((x) => x.id).join(" / ")}）`,
    });
  }

  // 同じ相手との同じ件のやり取りが何度も往復した
  const threads = new Map<string, FlowMessage[]>();
  for (const m of messages) {
    if (m.to.length !== 1 || !m.subject) continue;
    const key = `${[m.from, m.to[0]].sort().join("|")}|${topicOf(m.subject)}`;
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
    if (asked.length < 3 && askers.length < 2) continue;
    out.push({ kind: "asked_one_person", facts: asked.map((m) => m.id), people: [p.id, ...askers], text: `${p.name}への依頼・問いが ${asked.length} 件（差出人 ${askers.map(name).join("・")}。${asked.map((m) => m.id).join(" / ")}）` });
  }

  // 同じファイルを 2 人以上が書いた
  for (const f of files) {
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
  const written = files.filter((f) => f.content && f.touches.some((t) => t.op === "write"));
  for (let i = 0; i < written.length; i++) {
    for (let j = i + 1; j < written.length; j++) {
      const [a, b] = [written[i], written[j]];
      const wa = a.touches.find((t) => t.op === "write")!;
      const wb = b.touches.find((t) => t.op === "write")!;
      if (wa.actor === wb.actor || similarity(a.content!, b.content!) < 0.35) continue;
      out.push({ kind: "similar_work", facts: [wa.fact, wb.fact].filter((x): x is string => !!x), people: [wa.actor, wb.actor], text: `中身の似たファイルを別々に作った: ${a.path}（${name(wa.actor)}）と ${b.path}（${name(wb.actor)}）` });
    }
  }

  // 2 人以上に届いた用件（同じメール、または同じ件名）に、それぞれが返した
  const incoming = messages.filter((m) => m.via === "mail" && !ids.has(m.from));
  const groups = new Map<string, FlowMessage[]>();
  for (const m of incoming) {
    const key = `${m.from}|${topicOf(m.subject ?? "")}`;
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  for (const [key, ms] of groups) {
    const receivers = new Set(ms.flatMap((m) => m.to));
    const [sender, topic] = key.split("|");
    const replies = messages.filter((x) => receivers.has(x.from) && x.to.includes(sender) && x.t > ms[0].t);
    const repliers = [...new Set(replies.map((x) => x.from))];
    if (repliers.length < 2) continue;
    out.push({ kind: "answered_twice", facts: [...ms.map((m) => m.id), ...replies.map((x) => x.id)], people: repliers, text: `${sender} からの「${topic}」に、${repliers.map(name).join("・")} がそれぞれ返した（${replies.map((x) => x.id).join(" / ")}）` });
  }
  return out;
}

export function buildWorkFlow(input: FlowInput): WorkFlow {
  const messages = messagesOf(input);
  const files = filesOf(input);
  return { people: input.people, messages, files, signals: signalsOf(input, messages, files) };
}

/** 2 人以上が関わるやり取りがある（人をまたいだ流れを見る意味がある）。 */
export function hasExchange(flow: WorkFlow): boolean {
  return flow.messages.length > 0 || flow.files.some((f) => new Set(f.touches.map((t) => t.actor)).size > 1);
}

/** 評価役に渡す形の文字にする。 */
export function renderWorkFlow(flow: WorkFlow): string {
  const name = (id: string) => flow.people.find((p) => p.id === id)?.name ?? id;
  const L: string[] = ["## 人をまたいだ用件の流れ（先頭は事実の id。時刻順）"];
  for (const m of flow.messages) {
    const read = m.read.map((r) => `${name(r.by)}が開いた ${hhmm(r.tc)}`);
    const reply = m.reply ? `次の返し ${m.reply.id}（+${m.reply.after_min} 分）` : "返しなし";
    L.push(`- ${m.id} ${hhmm(m.tc)} ${name(m.from)}→${m.to.map(name).join("・")} ${m.via === "mail" ? `メール「${m.subject}」` : "声"}: ${oneLine(m.body, BODY_CHARS)} ／ ${[...read, reply].join("、")}`);
  }
  if (!flow.messages.length) L.push("- （発言もメールも無い）");
  L.push("", "## 規則で見つけた目安（問題とは限らない。理由のある待ちや分担どおりの仕事も同じ形になる）");
  for (const s of flow.signals) L.push(`- ${s.text}`);
  if (!flow.signals.length) L.push("- （なし）");
  if (flow.files.length) {
    L.push("", "## 読み書きしたファイル");
    for (const f of flow.files) {
      L.push(`- ${f.path}: ${f.touches.map((t) => `${name(t.actor)}が${t.op === "read" ? "読んだ" : "書いた"} ${hhmm(t.tc)}${t.fact ? `（${t.fact}）` : ""}`).join("、")}`);
      if (f.content) L.push(`  中身: ${oneLine(f.content, DOC_CHARS)}`);
    }
  }
  return L.join("\n");
}
