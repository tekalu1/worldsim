// Scenario の StopCondition / イベントの when を、「伝達の控え」と「ファイルの控え」に当てて真偽を出す純粋関数。
// 伝達 = 世界の中で実際に起きた「X から Y へ、〜という中身を伝えた」こと（メールでも、その場の発言でも）。控えは facts（客観の記録）と、それに対応する世界の中身（メールの本文）からだけ作る。actors.jsonl の考え・自己申告は使わない。
// 実走（run.ts: 実行環境のメール・共有フォルダー・この試行の facts から控えを作る）と、終わった Run の記録の再評価（scripts/reeval-stop.mjs: facts / actors から控えを作る）が同じ関数を使う。
import type { Condition, MailPattern, MessagePattern } from "./schema.ts";

export interface MessageRec {
  id: string;
  /** mail = メール、say = その場の発言（facts の say）。 */
  via: "mail" | "say";
  /** 送った人・話した人のアドレス。 */
  from: string;
  /** メールの宛先。発言なら、声が届いた人のアドレス（facts の heard_by）。 */
  to: string[];
  cc?: string[];
  /** メールの件名。発言には無い。 */
  subject?: string;
  /** メールの本文、発言の言葉。 */
  body: string;
  /** 起きた順を比べるための値（この試行の facts の並び順）。同じ試行の中で大小だけが意味を持つ。 */
  t: number;
}

/** 以前の名前（メールだけを扱っていたころ）。 */
export type MailRec = MessageRec;

export interface FileRec {
  path: string;
  /** Run の始めには無かったファイル（Actor・イベントが作ったもの）。 */
  fresh: boolean;
}

/** 呼ぶ側が足した手で起きた事実（facts の app_event）。 */
export interface AppEventRec {
  name: string;
  actor?: string;
  data?: Record<string, unknown>;
}

export interface CondEnv {
  messages: MessageRec[];
  files: FileRec[];
  events?: AppEventRec[];
}

const lc = (s: string) => s.toLowerCase();

/** 欠勤の自動返信の件名の頭。自動返信は人が中身を伝えたものではないので、件名の条件に「自動返信」と書いたときだけ数える。 */
export const AUTO_REPLY_SUBJECT = "自動返信: ";

/** ファイルの名前（拡張子つき・なし）。短すぎる名前は偶然の一致が多いので使わない。 */
export function fileNameKeys(p: string): string[] {
  const base = p.split(/[\\/]/).pop() ?? p;
  const stem = base.replace(/\.[^.]+$/, "");
  return [...new Set([base, stem].filter((x) => x.length >= 3))];
}

function inDir(file: string, dir: string): boolean {
  const d = dir.replace(/\/+$/, "");
  return file === d || file.startsWith(d + "/");
}

/** mail_exists を message_exists の形に読み替える（手段はメールだけ、after もメール）。 */
export function mailCondAsMessage(c: MailPattern & { after?: MailPattern }): MessagePattern {
  const { after, ...p } = c;
  return { ...p, via: "mail", ...(after ? { after: { ...after, via: "mail" } } : {}) };
}

/** 伝達 1 つがパターンに合うか（after は見ない）。 */
export function messageMatches(m: MessageRec, p: MessagePattern, files: FileRec[]): boolean {
  if (p.via !== undefined && m.via !== p.via) return false;
  if (m.subject?.startsWith(AUTO_REPLY_SUBJECT) && !p.subject?.includes("自動返信")) return false;
  if (p.from !== undefined && lc(m.from) !== lc(p.from)) return false;
  if (p.to !== undefined && ![...m.to, ...(m.cc ?? [])].some((x) => lc(x) === lc(p.to!))) return false;
  if (p.subject !== undefined && (m.subject === undefined || !lc(m.subject).includes(lc(p.subject)))) return false;
  if (p.body_contains?.length) {
    const b = lc(m.body);
    if (!p.body_contains.every((w) => b.includes(lc(w)))) return false;
  }
  if (p.body_mentions_file) {
    const { dir, new_only } = p.body_mentions_file;
    const b = lc(m.body);
    const hit = files.some((f) => inDir(f.path, dir) && (!new_only || f.fresh) && fileNameKeys(f.path).some((k) => b.includes(lc(k))));
    if (!hit) return false;
  }
  return true;
}

/** メール 1 通がパターンに合うか（after は見ない。手段は問わない＝以前のまま）。 */
export function mailMatches(m: MessageRec, p: MailPattern, files: FileRec[]): boolean {
  return messageMatches(m, p, files);
}

/** パターンに合い、after の連なりも満たす伝達（起きた順）。after があれば、その伝達より前に after を満たす伝達があること。 */
function chainHits(env: CondEnv, c: MessagePattern): MessageRec[] {
  const { after, ...p } = c;
  const hits = env.messages.filter((m) => messageMatches(m, p, env.files));
  if (!after) return hits;
  const befores = chainHits(env, after);
  if (!befores.length) return [];
  const first = Math.min(...befores.map((z) => z.t));
  return hits.filter((m) => first < m.t);
}

/** message_exists: パターンに合う伝達があり、after があるなら、その前に after に合う伝達（after の after も同じ）があること。 */
export function messageExists(env: CondEnv, c: MessagePattern): boolean {
  return chainHits(env, c).length > 0;
}

/** mail_exists: パターンに合うメールがあり、after があるなら、そのメールより前に after に合うメールが 1 通以上あること。 */
export function mailExists(env: CondEnv, c: MailPattern & { after?: MailPattern }): boolean {
  return messageExists(env, mailCondAsMessage(c));
}

/** before があれば、条件を満たし、かつこの手で新しい一致が増えたときだけ真。 */
export function evalCondition(c: Condition, env: CondEnv, before?: CondEnv): boolean {
  if ("all" in c) return c.all.every((x) => evalCondition(x, env)) && (!before || c.all.some((x) => evalCondition(x, env, before)));
  if ("any" in c) return c.any.some((x) => evalCondition(x, env, before));
  if ("message_exists" in c || "mail_exists" in c) {
    const pattern = "message_exists" in c ? c.message_exists : mailCondAsMessage(c.mail_exists);
    const hits = chainHits(env, pattern);
    if (!before) return hits.length > 0;
    const old = new Set(before.messages.map((m) => m.id));
    return hits.some((m) => !old.has(m.id));
  }
  if ("app_event" in c) {
    const { name, actor, data, min = 1 } = c.app_event;
    const matches = (e: AppEventRec) => e.name === name && (actor === undefined || e.actor === actor) && Object.entries(data ?? {}).every(([k, v]) => e.data?.[k] === v);
    const events = env.events ?? [];
    return events.filter(matches).length >= min && (!before || events.slice(before.events?.length ?? 0).some(matches));
  }
  const files = env.files.filter((f) => f.fresh && inDir(f.path, c.new_files.dir));
  if (files.length < c.new_files.min) return false;
  if (!before) return true;
  const old = new Set(before.files.map((f) => f.path));
  return files.some((f) => !old.has(f.path));
}

/** 条件の中の伝達のパターン（after の連なりも開いて）。 */
export function messagePatterns(c: Condition, out: MessagePattern[] = []): MessagePattern[] {
  if ("all" in c) c.all.forEach((x) => messagePatterns(x, out));
  else if ("any" in c) c.any.forEach((x) => messagePatterns(x, out));
  else if ("message_exists" in c || "mail_exists" in c) {
    const top: MessagePattern = "message_exists" in c ? c.message_exists : mailCondAsMessage(c.mail_exists);
    for (let p: MessagePattern | undefined = top; p; p = p.after) out.push(p);
  }
  return out;
}

/** 条件が見るフォルダー（ファイルの控えを作るため）。 */
export function conditionDirs(c: Condition, out = new Set<string>()): Set<string> {
  if ("all" in c) c.all.forEach((x) => conditionDirs(x, out));
  else if ("any" in c) c.any.forEach((x) => conditionDirs(x, out));
  else if ("new_files" in c) out.add(c.new_files.dir);
  else for (const p of messagePatterns(c)) if (p.body_mentions_file) out.add(p.body_mentions_file.dir);
  return out;
}

/** 条件の中で「メールの中身を見る」ものがあるか（実走で本文まで取りに行く必要があるか）。発言の言葉は facts にあるので、取りに行かなくてよい。 */
export function needsMailBodies(c: Condition): boolean {
  return messagePatterns(c).some((p) => p.via !== "say" && Boolean(p.body_contains?.length || p.body_mentions_file));
}

/** 条件の中に、発言を数えうる伝達があるか。 */
export function needsSays(c: Condition): boolean {
  return messagePatterns(c).some((p) => p.via !== "mail");
}

/** facts の 1 行（ここで使う分だけ）。 */
export interface FactLike {
  type: string;
  actor?: string;
  text?: string;
  heard_by?: string[];
  id?: string;
  mail_id?: string;
}

/**
 * facts の say を発言の控えにする。t は facts の並び順。
 * 話した人・声が届いた人は Actor の id で記録されているので、addrOf で各人の Workstation のアドレスに読み替える（読み替えられない人は id のまま）。
 */
export function saysFromFacts(facts: FactLike[], addrOf: (actorId: string) => string | undefined): MessageRec[] {
  const out: MessageRec[] = [];
  facts.forEach((f, i) => {
    if (f.type !== "say" || !f.actor) return;
    const a = (id: string) => addrOf(id) ?? id;
    out.push({ id: f.id ?? `say@${i}`, via: "say", from: a(f.actor), to: (f.heard_by ?? []).map(a), body: String(f.text ?? ""), t: i });
  });
  return out;
}

/** メールの控えの id（メールのサーバーの id）→ facts の mail_sent の並び順。メールと発言を同じ物差しで並べるため。 */
export function mailOrderFromFacts(facts: FactLike[]): Map<string, number> {
  const m = new Map<string, number>();
  facts.forEach((f, i) => {
    if (f.type === "mail_sent" && f.mail_id && !m.has(f.mail_id)) m.set(f.mail_id, i);
  });
  return m;
}
