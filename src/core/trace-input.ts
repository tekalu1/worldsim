import { readBlob, type ActorStepRecord, type FactBase } from "./records.ts";
import { readJson, readJsonl, type RecordStore } from "./store.ts";
import type { Exposure, FieldValue, Place, Production, WorkTrace } from "./trace.ts";
import type { Action, AppEvent } from "./actions.ts";
import { personNames, type World } from "./schema.ts";

export interface TraceInput {
  people: WorkTrace["people"];
  facts: FactBase[];
  steps: ActorStepRecord[];
  store?: RecordStore;
  events?: { id: string; action: { kind: string; [k: string]: unknown } }[];
}
export function recordsOf(store: RecordStore): TraceInput {
  const world = readJson<{ world: World }>(store, "resolved_world.json")?.world;
  const people = (world?.actors ?? []).map(a => ({ id: a.id, name: a.name, mail: world?.infrastructure.workstations[a.workstation]?.mail }));
  return { store, people, facts: readJsonl(store, "facts.jsonl"), steps: readJsonl(store, "actors.jsonl") };
}

const objectOf = (url: string) => url.split(/[?#]/)[0].replace(/\/$/, "");

function mentions(text: string, name: string): boolean {
  return text.normalize("NFKC").split("@").slice(1)
    .some(part => part.startsWith(name) && !/[A-Za-z0-9_-]/.test(part[name.length] ?? ""));
}
const label = (s: string) => s.normalize("NFKC").replace(/[\s*:]+$/g, "").trim();
/** 文の照合用に、空白・記号・書式の印を落とす。 */
export const clean = (s: string) => s.normalize("NFKC").replace(/[\s\p{P}\p{S}\p{C}]/gu, "");
/** 短い語の偶然の一致を、同じ文と扱わないための長さ。 */
export const DISTINCT_CHARS = 12;
const OMITTED = /…\(.*省略/;
const INPUT = /^\s*- '?(?:option|textbox|combobox|button)\b/;
const NODE = /^(\s*)- '?([a-z]+)(?=[ :']|$)((?: "(?:[^"\\]|\\.)*")?)(?: \[[^\]]*\])*'?:?/;

/** 画面に出ている文。入力欄・選択肢・ボタンの中身は、まだ誰にも見せていない文なので除く。 */
export function shownRows(page: string): string[] {
  return page.split("\n").filter(l => !INPUT.test(l) && !OMITTED.test(l))
    .map(l => clean(l.replace(NODE, (_all, _indent, _role, name) => name + " "))).filter(Boolean);
}

/** 画面の本文。移動や操作のための部品（リンク・ボタン・入力欄）を除く。文の途中のリンクは残す。 */
export function prose(page: string): string[] {
  const out: string[] = [];
  let skip = -1, joined = -1;
  for (const line of page.split("\n")) {
    if (OMITTED.test(line)) continue;
    const m = NODE.exec(line);
    if (!m) {
      if (line.trim()) out.push(line.trim());
      continue;
    }
    const depth = m[1].length, role = m[2];
    if (skip >= 0 && depth > skip) continue;
    skip = -1;
    if (/^(?:option|textbox|combobox|button|img|link)$/.test(role)) {
      skip = depth;
      if (role !== "link" || joined !== depth) continue;
    }
    const text = (line.slice(m[0].length).trim() || m[3].trim()).replace(/^"(.*)"$/, "$1");
    const inline = role === "text" || role === "link";
    if (!inline || depth !== joined) joined = -1;
    if (!clean(text)) continue;
    // 同じ段に続く文とリンクは、1 つの文。
    if (joined === depth) out[out.length - 1] += " " + text;
    else out.push(text);
    if (inline) joined = depth;
  }
  return out;
}

/** 文書を丸ごと入れ直す編集でも、書いた人が加えた文と消した文だけを取り出す。 */
export function edited(before: string, after: string): { added: string; removed: string } {
  const old = clean(before);
  if (old.length >= DISTINCT_CHARS && clean(after).startsWith(old)) {
    // 濁点の合成や 2 単位の漢字があるので、1 文字ずつ数えず、もとの文を含む最短の先頭を探す。
    let lo = 0, hi = after.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (clean(after.slice(0, mid)).length < old.length) lo = mid + 1;
      else hi = mid;
    }
    return { added: after.slice(lo).replace(/^[\s\p{Po}\p{Pd}]+/u, ""), removed: "" };
  }
  const without = (from: string, other: string) => {
    const lines = new Set(other.split("\n").map(clean)), all = clean(other);
    return from.split("\n").filter(l => {
      const c = clean(l);
      return c ? !lines.has(c) && !(c.length >= DISTINCT_CHARS && all.includes(c)) : false;
    }).join("\n");
  };
  return { added: without(after, before), removed: without(before, after) };
}

const file = (path: string) => path.replace(/\/+/g, "/").replace(/\/\.\//g, "/");
function value(s: string, choice = false): FieldValue {
  if (!s) return { kind: "empty" };
  if (choice) return { kind: "choice", value: s };
  const v = s.normalize("NFKC").trim();
  if (/^0\d+$/.test(v)) return { kind: "identifier", value: v };
  const date = /^(\d{4})[-/年](\d\d?)[-/月](\d\d?)日?$/.exec(v);
  if (date) return { kind: "date", value: [date[1], ...date.slice(2).map(x => x.padStart(2, "0"))].join("-") };
  const n = /^([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*([^\d\s]+)?$/.exec(v);
  if (n) return { kind: "number", value: n[1].replaceAll(",", ""), unit: n[2] };
  return { kind: "text", value: s };
}

export function capture(input: TraceInput): WorkTrace {
  const { people, facts, steps, store } = input;
  const meta = store && readJson(store, "run_meta.json");
  const until = Math.max(0, ...facts.map(f => f.t), ...steps.map(s => s.t));
  const trace: WorkTrace = { version: 1, trial: meta?.trial ?? null, until, people, actions: [], exposures: [], productions: [], links: [], copies: [], expectations: [], deliveries: [], cases: [], segments: [], gaps: [] };
  const who = (s: unknown) => people.find(p => p.mail && p.mail.toLowerCase() === String(s).toLowerCase())?.id ?? String(s);
  const byStep = new Map(steps.map(s => [s.step, s]));
  const groups = new Map<number, FactBase[]>();
  for (const f of facts) if (f.step != null) {
    if (!groups.has(f.step)) groups.set(f.step, []);
    groups.get(f.step)!.push(f);
  }
  // 観察は手の最初、同じ手で起きた変更や通知は事実の記録順。
  const stride = facts.length + 2;
  const orderOf = (s: ActorStepRecord) => stride * s.step;
  const factOrder = new Map<FactBase, number>();
  let last = 0;
  for (const [i, f] of facts.entries()) {
    if (f.step) last = Math.max(last, f.step);
    factOrder.set(f, last * stride + i + 1);
  }
  const draft = new Map<string, Map<string, Production>>();
  const seen = new Set<string>();
  const add = (p: Omit<Production, "id">) => {
    const entry = { ...p, id: "p" + trace.productions.length };
    trace.productions.push(entry);
    return entry;
  };
  for (const f of facts) {
    if (f.step && !byStep.has(f.step) && f.type === "action_result")
      trace.gaps.push({ actor: f.actor, step: f.step, from: f.t, to: f.t, what: "not_recorded" });
    const a = f.step ? byStep.get(f.step)?.action as Action | undefined : undefined;
    const base = { actor: f.actor ?? null, status: "committed" as const, source: { facts: f.id ? [f.id] : [], step: f.step }, t: f.t, tc: typeof f.tc === "string" ? f.tc : undefined, order: factOrder.get(f)! };
    if (f.type === "mail_sent") {
      const text = String(f.body ?? (a?.type === "send_mail" ? a.body : input.events?.find(e => "event:" + e.id === f.by)?.action.body ?? ""));
      const to = [f.to ?? []].flat().map(who);
      const subject = String(f.subject ?? "");
      const author = f.actor ?? (f.author as string | undefined);
      if (typeof f.author_fact === "string") base.source.facts.push(f.author_fact);
      // 通知の送信元と変更の書き手は別。自動送信を本人の催促に数えない。
      add({ ...base, actor: author ?? null, from: f.actor ?? who(f.from), to, subject, text,
        basis: to.length === 1 && !String(f.by).startsWith("app") ? "addressed" : undefined,
        place: { kind: "mail", object: String(f.mail_id ?? f.id) } });
    } else if (f.type === "say" || f.type === "carried_voice") {
      if (f.type === "carried_voice") base.order = 0;
      const heard = (f.heard_by ?? []) as string[];
      const away = (f.absent as string[] | undefined)?.includes(String(f.to));
      const directed = f.to && (away || heard.includes(String(f.to)));
      add({ ...base, to: directed ? [String(f.to)] : heard, basis: directed ? "addressed" : undefined,
        place: { kind: "voice", object: String(f.id) }, text: (away ? "（相手は席にいない）" : "") + String(f.text) });
    } else if (f.type === "file_created" || f.type === "file_modified") {
      const src = typeof f.from === "string" && trace.productions.findLast(p => p.place.kind === "file" && p.place.object === file(String(f.from)));
      add({ ...base, place: { kind: "file", object: file(String(f.path)), version: f.id }, copyOf: src ? src.id : undefined,
        text: a?.type === "write_file" ? a.content : src ? src.text : String(f.content ?? "") });
    } else if (f.type === "app_event" && f.change && groups.get(f.step!)?.some(x => x.type === "action_result" && x.ok)) {
      const c = f.change as NonNullable<AppEvent["change"]>;
      add({ ...base, place: { kind: "app", object: c.object, field: c.field, version: c.version ?? f.id }, text: c.after,
        before: c.before === undefined ? undefined : value(c.before), value: value(c.after), to: c.to ? [c.to] : [], basis: c.to ? "rule" : undefined });
    }
  }

  for (const s of steps) {
    const a = s.action as Action | null;
    const { actor, step, t, observation: obs } = s;
    const group = groups.get(step) ?? [];
    const result = group.find(f => f.type === "action_result");
    const source = { step, facts: result?.id ? [result.id] : [] };
    const order = orderOf(s);
    trace.actions.push({ actor, step, t, wait: a?.type === "wait" });
    const full = obs && store && readBlob(store, obs.blob);
    // 観察は、手に取りかかった時刻に見たもの
    const from = s.began ?? t;
    const gap = (what: string, to = from) => trace.gaps.push({ actor, step, from, to, what });
    if (full === undefined || s.blocked === "llm_error" || !result) gap("not_recorded", result ? from : t);
    if (obs?.screen && full && (obs.screen.end > full.length || obs.screen.start < 0)) gap("not_recorded");
    if (obs?.omitted?.length) gap("omitted");
    const show = (place: Place, start: number, end: number, origin?: string, evidence = source) => {
      if (!obs || full === undefined || start < 0 || end > full.length || end <= start) return;
      const text = full.slice(start, end);
      const key = JSON.stringify([actor, place, text]);
      const e: Exposure = { id: "e" + trace.exposures.length, actor, t: from, order, place, text, origin,
        first: !seen.has(key), source: evidence, blob: obs.blob, range: [start, end] };
      seen.add(key);
      trace.exposures.push(e);
      return e;
    };
    const screen = obs?.screen;
    const page = screen && full?.slice(screen.start, screen.end);
    if (full && obs && s.blocked !== "llm_error") {
      show({ kind: "observation", object: actor }, 0, full.length);
      if (screen && page) show({ kind: "app", object: objectOf(screen.url) }, screen.start, screen.end);
      for (const id of obs.heard ?? []) {
        const p = trace.productions.find(x => x.place.kind === "voice" && x.place.object === id);
        if (!p || !p.text) continue;
        const start = full.indexOf("「" + p.text + "」");
        if (start >= 0) show(p.place, start + 1, start + 1 + p.text.length, p.id);
      }
      if (obs.carried && obs.result) show(obs.carried, ...obs.result);
      const prev = byStep.get(obs.resultOf!);
      const read = prev?.action as Action | undefined;
      const ok = groups.get(obs.resultOf!)?.find(f => f.type === "action_result" && f.ok);
      if (prev?.actor === actor && prev.step < step && obs.result && ok) {
        const [start, end] = obs.result;
        const text = full.slice(start, end);
        const evidence = { step, facts: ok.id ? [ok.id] : [] };
        const partial = obs.omitted?.some(o => o.unit === "char");
        if (read?.type === "read_mail") {
          const p = trace.productions.find(x => x.place.kind === "mail" && x.place.object === read.id);
          const sep = text.indexOf("\n\n");
          if (sep >= 0) show({ kind: "mail", object: read.id }, start + sep + 2, end, partial ? undefined : p?.id, evidence);
        } else if (read?.type === "read_file") {
          const path = file(text.split(":\n", 1)[0] || read.path);
          const p = trace.productions.findLast(x => x.place.kind === "file" && x.place.object === path && x.order < orderOf(prev));
          const body = text.indexOf(":\n");
          if (body >= 0) show(p?.place ?? { kind: "file", object: path }, start + body + 2, end, partial ? undefined : p?.id, evidence);
        } else if (read?.type === "app") {
          const changes = trace.productions.filter(x => x.source.step === prev.step && x.place.kind === "app");
          show({ kind: "app", object: changes[0]?.place.object ?? String(read.args.object ?? read.args.id ?? read.name) }, start, end);
        }
      }
    }
    if (s.blocked === "driver_error") gap("not_recorded", t);
    if (!a || !result?.ok) continue;
    const pending = draft.get(actor) ?? new Map<string, Production>();
    draft.set(actor, pending);
    if (a.type === "goto" || group.some(f => f.type === "field_input" && f.hidden)) pending.clear();
    const inputFact = group.find(f => f.type === "field_input");
    const field = inputFact?.field as { name: string; before: string; after: string; type: string } | undefined;
    if ((a.type === "fill" || a.type === "select") && screen && page) {
      const line = page.split("\n").find(l => l.includes("[ref=" + a.ref + "]"));
      const name = label(field?.name || line?.match(/"([^"]+)"/)?.[1] || "");
      if (name && !inputFact?.hidden) {
        const text = field?.after ?? (a.type === "fill" ? a.text : [a.option].flat().join(", "));
        const choice = a.type === "select" || field?.type?.startsWith("select");
        const before = field?.before ?? line?.split("]: ")[1];
        const evidence = inputFact?.id ? { step, facts: [inputFact.id, ...source.facts] } : source;
        const p = add({ actor, t, order: factOrder.get(inputFact ?? result)!, source: evidence, status: "draft", place: { kind: "app", object: objectOf(screen.url), field: name },
          text, value: value(text, choice), before: before == null ? undefined : value(before, choice) });
        pending.set(name, p);
      }
    }
    const write = group.find(f => f.type === "write_response");
    if (!write || !pending.size || !s.snapshot || !["click", "press"].includes(a.type)) continue;
    const saved = store?.readText(s.snapshot);
    if (!saved) { gap("not_recorded", t); continue; }
    const [, url, , ...lines] = saved.split("\n");
    const object = objectOf(url ?? "");
    const rows = shownRows(lines.join("\n")), body = rows.join("");
    const inputs = clean(lines.filter(l => INPUT.test(l)).join("\n"));
    const silent = Number(write.status) === 204;
    for (const [name, d] of pending) {
      const old = d.before && "value" in d.before ? d.before.value : "";
      const choice = d.value?.kind === "choice";
      // 確かめのための表示（プレビュー）では、入力欄に同じ文が残る。まだ保存されていない。
      const whole = clean(d.text);
      if (!silent && !choice && whole.length >= DISTINCT_CHARS && inputs.includes(whole)) continue;
      pending.delete(name);
      const { added, removed } = choice ? { added: d.text === old ? "" : d.text, removed: old } : edited(old, d.text);
      if (!clean(added)) continue;
      const p: Production = { ...d, text: added, value: value(added, choice), before: d.before && value(removed, choice) };
      const long = added.split("\n").map(clean).filter(l => l.length >= 6);
      const visible = long.length ? long.some(l => body.includes(l)) : body.includes(clean(added));
      if (!visible && !silent) continue;
      if (p.value?.kind === "text" && p.text.length < 6 && !rows.some(l => l.includes(clean(p.text)) && l.includes(clean(p.place.field!))) && !silent) continue;
      const person = people.filter(x => x.id !== actor && (p.value?.kind === "choice"
        ? [...personNames(x.name), x.id].includes(p.text) : [...personNames(x.name), x.id].some(n => mentions(p.text, n))));
      const target = person.length === 1 ? person[0].id : undefined;
      add({ ...p, t, order: factOrder.get(write)!, place: { ...p.place, object, version: write.id },
        source: { step, facts: [...p.source.facts, ...source.facts, ...(write.id ? [write.id] : [])] }, status: "committed",
        to: target ? [target] : [], basis: target ? p.value?.kind === "choice" ? "assigned" : "addressed" : undefined });
    }
  }
  trace.productions.sort((a, b) => a.t - b.t || a.order - b.order);
  return trace;
}
