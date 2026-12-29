// 職場の資料のフォルダーから、模擬の職場（World・Scenario）を作る。決めごとは core/intake.ts、AI への聞き方は core/intake-ask.ts、置き場は intake-store.ts。
// 資料ごとに読む → 引用を確かめる → 名前を架空にする → 組み立てる → 根拠と漏れを確かめる。読み終えた資料は控えを残すので、止めても続きから始められる。
import fs from "node:fs";
import path from "node:path";
import { stringify } from "yaml";
import { CostBudget, withBudget } from "./core/budget.ts";
import { checkBasis, checkQuotes, fakeNames, IntakeError, itemsOf, leaks, locate, masker, openGuesses, settle, unknowns, type Basis, type Claim, type PaperReport, type Progress, type RawClaim, type Source } from "./core/intake.ts";
import { buildOffice, isSaid, matchTroubles, readSource, type Draft } from "./core/intake-ask.ts";
import { NoAnswerError } from "./core/judge-json.ts";
import type { LlmProvider, LlmResult } from "./core/llm.ts";
import { pool } from "./core/pool.ts";
import { DEFAULT_DATE, parseClock, type Scenario, type World } from "./core/schema.ts";
import { ValidationError } from "./core/validate.ts";
import { office } from "./embed/office.ts";
import { gather, intakeDir, isEdited, lines, put, readIntake, readLines, readObject, saveProgress, type IntakeState, type ReadRecord } from "./intake-store.ts";
import { apiKeyFromEnv } from "./llm/anthropic.ts";
import { createProvider, resolveLlmKind, type ProviderOptions } from "./llm/index.ts";
import { parseScenario, parseWorld } from "./load.ts";

export interface IntakeOptions {
  /** .worldsim/intake/ の下の名前。省くとフォルダーの名前。 */
  name?: string;
  /** 置き場の親。省くと .worldsim/intake。 */
  base?: string;
  llm?: ProviderOptions["kind"];
  model?: string;
  concurrency?: number;
  budget?: CostBudget;
  /** AI を差し替える（試験用）。 */
  provider?: LlmProvider;
  log?: (m: string) => void;
  /** 中止の合図。読み終えた資料の控えを残して、IntakeError（stopped）を投げる。 */
  signal?: AbortSignal;
  /** 進み具合が変わるたびに呼ぶ。 */
  onProgress?: (p: Progress) => void;
}

export interface IntakeResult {
  dir: string;
  world: World;
  scenario: Scenario;
  sources: Source[];
  claims: Claim[];
  basis: Record<string, Basis>;
  paper: PaperReport;
  llm: { calls: number; cost_usd: number; sent_chars: number; wall_ms: number };
}

/** 1 回に読ませる長さ（字）。 */
const CHUNK_CHARS = 12_000;

/** 行の切れ目で分ける。 */
function chunks(text: string): string[] {
  const out = [""];
  for (const line of text.split(/(?<=\n)/)) {
    if (out.at(-1)!.length + line.length > CHUNK_CHARS && out.at(-1)) out.push("");
    out[out.length - 1] += line;
  }
  return out;
}

const batches = <T>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, (i + 1) * n));

// ---- 組み立て ----

const OUTSIDE = "guest.example.test";
const SHARED = "shared";

/** 下書きから World・Scenario と、項目ごとの根拠（確かめる前）を作る。 */
function assemble(d: Draft, papers: { source: Source; text: string; path: string }[]): { world: World; scenario: Scenario; grounds: Record<string, { from: string[]; guess: string; given?: boolean }> } {
  const ids = new Set(d.people.map((p) => p.id));
  const addr = (who: string) => (ids.has(who) ? `${who}@example.test` : `${who.toLowerCase().replace(/[^a-z0-9]+/g, "") || "guest"}@${OUTSIDE}`);
  const files = [...papers.map((p) => ({ path: p.path, content: p.text })), ...d.files.map(({ path, content }) => ({ path, content }))];
  const twice = files.find((f, i) => files.findIndex((x) => x.path === f.path) !== i);
  if (twice) throw new Error(`files の ${twice.path} は、もう共有フォルダーにある`);
  const world = parseWorld(
    office({
      name: d.name,
      introduce: true,
      rooms: { office: d.place.name },
      services: { mail: { kind: "mailpit" }, [SHARED]: { kind: "shared_folder", files } },
      people: d.people.map((p) => ({ id: p.id, name: p.name, role: p.role, goal: p.goal.text, behavior: p.waits ? "reactive" : "active", knowledge: p.knows.map((k) => k.text) })),
    }),
  );
  const start = parseClock(d.start.at), stop = parseClock(d.stop.at);
  if (stop <= start) throw new Error("stop は start より後にする");
  const events = [...d.events].sort((a, b) => parseClock(a.time.at) - parseClock(b.time.at));
  for (const e of events) {
    if (parseClock(e.time.at) < start || parseClock(e.time.at) >= stop) throw new Error(`連絡の時刻 ${e.time.at} が、仕事の時間の外`);
    const stranger = e.to.find((t) => !ids.has(t));
    if (stranger !== undefined || !e.to.length) throw new Error(`events の to は people の id で書く: ${stranger ?? "空"}`);
  }
  if (!events.some((e) => e.kind === "mail") && d.people.every((p) => p.waits)) throw new Error("仕事を始める連絡も、自分から動く人も無い");
  const tasks = d.tasks.map((t) => ({ t, when: { ...(t.done.sender ? { from: addr(t.done.sender) } : {}), ...(t.done.to ? { to: addr(t.done.to) } : {}), ...(t.done.words.filter(Boolean).length ? { body_contains: t.done.words.filter(Boolean) } : {}) } }));
  const scenario = parseScenario(
    {
      name: d.name,
      date: DEFAULT_DATE,
      start: d.start.at,
      stop: { at: d.stop.at },
      goals: tasks.filter((x) => Object.keys(x.when).length).map(({ t, when }) => ({ name: t.name, when: { message_exists: when } })),
      events: events.map((e, i) => ({
        id: `e${i + 1}`,
        type: e.kind === "mail" ? "external" : "state_change",
        at: e.time.at,
        action: e.kind === "mail" ? { kind: "mail", from: addr(e.sender), from_name: d.people.find((p) => p.id === e.sender)?.name ?? (e.sender_name || e.sender), to: e.to.map(addr), subject: e.subject, body: e.body } : { kind: e.kind, actor: e.to[0] },
      })),
      limits: { max_llm_calls: 120, max_cost_usd: 2, max_steps_per_actor: 40 },
    },
    world,
  );
  const grounds: Record<string, { from: string[]; guess: string; given?: boolean }> = { "topology.locations[0]": d.place, start: d.start, stop: d.stop };
  d.people.forEach((p, i) => {
    grounds[`actors[${i}]`] = p;
    grounds[`actors[${i}].goal`] = p.goal;
    const auto = world.actors[i].initial_knowledge.length - p.knows.length;
    for (let k = 0; k < auto; k++) grounds[`actors[${i}].initial_knowledge[${k}]`] = { from: [], guess: "全員が 1 つの部屋に居て、メールと共有フォルダーを使えるとした" };
    p.knows.forEach((x, k) => (grounds[`actors[${i}].initial_knowledge[${auto + k}]`] = x));
  });
  papers.forEach((p, i) => (grounds[`services.${SHARED}.files[${i}]`] = { from: [p.source.id], guess: "", given: true }));
  d.files.forEach((f, i) => (grounds[`services.${SHARED}.files[${papers.length + i}]`] = f));
  tasks.filter((x) => Object.keys(x.when).length).forEach(({ t }, i) => (grounds[`goals[${i}]`] = t));
  events.forEach((e, i) => {
    grounds[`events[${i}]`] = e;
    grounds[`events[${i}].at`] = e.time;
  });
  return { world, scenario, grounds };
}

const DEFAULT_MODEL = "sonnet";

/** 道具を持たない AI の口。 */
function provider(o: Pick<IntakeOptions, "llm" | "model" | "provider">): { llm: LlmProvider; to: string } {
  const model = o.model ?? DEFAULT_MODEL;
  if (o.provider) return { llm: o.provider, to: o.provider.name };
  const kind = resolveLlmKind(o.llm, "isolated");
  if (kind === "scripted") throw new IntakeError("bad_llm", "資料は AI が読むので、台本（scripted）では動かない。--llm は api か cli");
  if (kind === "api" && !apiKeyFromEnv()) throw new IntakeError("no_key", "Claude API の鍵がありません。環境変数 WORLDSIM_ANTHROPIC_API_KEY を設定するか、--llm cli を指定してください。");
  return { llm: createProvider({ kind: o.llm, model, profile: "isolated", timeoutMs: 600_000 }), to: `Anthropic（${kind}、${model}）` };
}

/** 同時に size 本まで流す。中止されたら、走っている呼び出しが止まるのを少しだけ待って、投げる。 */
function gate(llm: LlmProvider, size: number, signal?: AbortSignal): LlmProvider {
  let free = size;
  const waiting: (() => void)[] = [];
  const stopped = () => new IntakeError("stopped", "止めた。もう一度始めると、読み終えた所の続きから進む");
  const aborted = new Promise<void>((r) => signal?.addEventListener("abort", () => r(), { once: true }));
  return {
    name: llm.name,
    async complete(req) {
      if (free > 0) free--;
      else await new Promise<void>((r) => waiting.push(r));
      try {
        if (signal?.aborted) throw stopped();
        const call = llm.complete({ ...req, signal });
        await Promise.race([call, aborted]);
        if (!signal?.aborted) return await call;
        await Promise.race([call.catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
        throw stopped();
      } finally {
        const next = waiting.shift();
        if (next) next();
        else free++;
      }
    },
  };
}

type PrepareOptions = Pick<IntakeOptions, "name" | "base" | "llm" | "model" | "provider">;

async function prepare(folder: string, o: PrepareOptions) {
  const dir = intakeDir(folder, o);
  let to: string | null = null;
  try {
    const p = provider(o);
    to = p.to;
    if (!o.provider) p.llm.dispose?.();
  } catch (e) {
    if (!(e instanceof IntakeError)) throw e; // 送り先が決まらないことは、始めるときに言う
  }
  return { dir, ...(await gather(folder, dir, to, o.model ?? DEFAULT_MODEL)) };
}

/** 集めて文字にし、置き場を作る。どこへも送らない。何度呼んでもよい。 */
export async function prepareIntake(folder: string, o: PrepareOptions = {}): Promise<IntakeState> {
  return readIntake((await prepare(folder, o)).dir)!;
}

export async function intake(folder: string, o: IntakeOptions = {}): Promise<IntakeResult> {
  const place = intakeDir(folder, o);
  if (isEdited(place)) throw new IntakeError("edited", `手で直した職場があるので、上書きしない: ${path.relative(process.cwd(), place) || place}。流すなら worldsim run、作り直すなら --name で別の名前にする`);
  const { dir, sources, texts, progress: ready } = await prepare(folder, o);
  const progress: Progress = { ...ready, state: "running", stage: "read", reading: [], started: new Date().toISOString(), pid: process.pid, error: undefined };
  const step = (v: Partial<Progress>) => {
    Object.assign(progress, v);
    saveProgress(dir, progress);
    o.onProgress?.({ ...progress });
  };
  step({});
  let raw: LlmProvider | undefined;
  try {
    if (!texts.size) throw new IntakeError("no_readable", `読める資料が無い: ${folder}${sources.length ? `（${sources.map((s) => `${s.title}: ${s.unread!.message}`).join("、")}）` : ""}`);
    const p = provider(o);
    raw = p.llm;
    const llm = gate(withBudget(raw, o.budget, { throws: true }), o.concurrency ?? 3, o.signal);
    const made = await build({ dir, sources, texts, model: o.model ?? DEFAULT_MODEL, llm, to: p.to, say: o.log ?? ((m) => console.error(m)), step, progress });
    step({ state: "done", pid: null });
    return made;
  } catch (e) {
    const err = e instanceof IntakeError ? e : o.budget?.exceeded ? new IntakeError("budget", o.budget.message) : e instanceof NoAnswerError ? new IntakeError("no_answer", e.message) : (e as Error);
    const code = err instanceof IntakeError ? err.code : "failed";
    step({ reading: [], pid: null, ...(code === "stopped" ? { state: "stopped" } : { state: "failed", error: { code, message: err.message } }) });
    throw err;
  } finally {
    try {
      if (!o.provider) raw?.dispose?.();
    } catch (e) {
      if (!o.signal?.aborted) throw e; // 止めた直後は、終わりきっていない claude が一時フォルダーを使っていて消せないことがある
    }
  }
}

/** 言えることの一覧。読み終えた資料の分だけを、資料の順に並べる。 */
function claimsFrom(sources: Source[], texts: Map<string, string>, readOf: (s: Source) => ReadRecord | undefined, mine: Claim[]): Claim[] {
  const found = sources.flatMap((s) => {
    const r = readOf(s);
    if (!r) return [];
    const cs = checkQuotes(r.claims.map((c): RawClaim => ({ ...c, source: s.id })), sources, texts);
    return settle(cs, new Map(cs.map((c, i) => [c.id, r.said[i]])));
  });
  // 人が直した物は、直す前の文が同じなら、その場所に置く。読み直して文が変わっていれば、人が足した物として残す
  const placed = new Map(mine.filter((c) => found.some((f) => f.id === c.id && f.text === c.was)).map((c) => [c.id, c]));
  const added = mine.filter((c) => !placed.has(c.id)).map((c, i) => ({
    ...c,
    id: `p${i + 1}`,
    from: c.from.flatMap((f) => {
      const source = [...texts].find(([, t]) => t.includes(f.quote))?.[0];
      return source ? [{ ...f, source }] : [];
    }),
  }));
  return [...added, ...found.map((c) => placed.get(c.id) ?? c)];
}

interface Job { dir: string; sources: Source[]; texts: Map<string, string>; model: string; llm: LlmProvider; to: string; say: (m: string) => void; step: (v: Partial<Progress>) => void; progress: Progress }

async function build({ dir, sources, texts, model, llm, to, say, step, progress }: Job): Promise<IntakeResult> {
  const t0 = Date.now(), at = (f: string) => path.join(dir, f);
  const reads = new Map(readLines<ReadRecord>(at("reads.jsonl")).filter((r) => r.model === model).map((r) => [r.sha256, r]));
  const readOf = (s: Source) => (texts.has(s.id) ? reads.get(s.sha256) : undefined);
  const left = sources.filter((s) => texts.has(s.id) && !readOf(s));
  say(`資料 ${left.length} 件・${left.reduce((n, s) => n + s.chars, 0).toLocaleString("en")} 字を ${to} へ送ります${texts.size > left.length ? `。読み終えた ${texts.size - left.length} 件は読み直さない` : ""}（送った記録: ${path.relative(process.cwd(), at("sent.jsonl"))}）`);
  for (const s of sources.filter((x) => x.unread)) say(`読めない: ${s.title}（${s.unread!.message}）`);

  const usage = { calls: 0, cost_usd: 0, sent_chars: 0, wall_ms: 0 };
  const account = (r: LlmResult) => {
    usage.calls++;
    usage.cost_usd += r.costUsd;
  };
  /** 1 回の呼び出しで送るものを、送る前に書き残す。 */
  const sent = (what: string, ids: string[], chars: number) => {
    usage.sent_chars += chars;
    fs.appendFileSync(at("sent.jsonl"), lines([{ at: new Date().toISOString(), to, what, sources: ids, chars }]));
  };
  /** 引用だけを見て言えるか、をまとめて聞く。 */
  const said = async (pairs: { key: string; quotes: string[]; text: string; ids: string[] }[]) => {
    const out = new Map<string, boolean>();
    await Promise.all(batches(pairs, 25).map(async (b) => {
      sent("引用を確かめる", [...new Set(b.flatMap((p) => p.ids))], b.reduce((n, p) => n + p.text.length + p.quotes.join("").length, 0));
      (await isSaid(llm, b, account)).forEach((ok, i) => out.set(b[i].key, ok));
    }));
    return out;
  };

  const mine = readLines<Claim>(at("claims.jsonl")).filter((c) => c.by === "person");
  let claims: Claim[] = [];
  /** 読み終えた分を、資料と言えることの一覧に入れる。不明は、全部読むまで分からない。 */
  const collect = (reading: string[] = []) => {
    for (const s of sources) {
      const r = readOf(s);
      if (r) for (const f of ["type", "about", "use", "date"] as const) if (!s.fixed?.includes(f)) Object.assign(s, { [f]: r[f] });
    }
    claims = claimsFrom(sources, texts, readOf, mine);
    const read = sources.filter(readOf).map((s) => s.id);
    if (read.length === texts.size) {
      const inside = new Set(sources.filter((s) => s.use === "inside").map((s) => s.id));
      claims.push(...unknowns(claims.filter((c) => c.kind !== "trouble" && (c.by === "person" || c.from.some((f) => inside.has(f.source))))));
    }
    put(at("sources.jsonl"), lines(sources));
    put(at("claims.jsonl"), lines(claims));
    step({ read, reading });
  };
  collect();
  // 同じ中身の資料が 2 つあれば、1 度だけ読む
  await pool(left.filter((s, i) => left.findIndex((x) => x.sha256 === s.sha256) === i), 3, async (s) => {
    step({ reading: [...progress.reading, s.id] });
    const text = texts.get(s.id)!;
    const parts = await Promise.all(chunks(text).map((part) => {
      sent("読む", [s.id], part.length);
      return readSource(llm, s.title, part, account);
    }));
    const found = parts.flatMap((r) => r.claims);
    const ok = await said(found.flatMap((c, i) => {
      const quotes = c.quotes.flatMap((q) => locate(text, q)?.quote ?? []);
      return quotes.length === c.quotes.length ? [{ key: String(i), quotes, text: c.text, ids: [s.id] }] : [];
    }));
    const r: ReadRecord = {
      sha256: s.sha256, model, type: parts[0].type, date: parts.map((x) => x.date).find(Boolean) ?? null,
      use: parts.some((x) => x.use === "outside") ? "outside" : "inside", about: parts.some((x) => x.about === "other") ? "other" : "own",
      claims: found, names: parts.flatMap((x) => x.names), said: found.map((_, i) => ok.get(String(i)) ?? false),
    };
    fs.appendFileSync(at("reads.jsonl"), lines([r]));
    reads.set(s.sha256, r);
    collect(progress.reading.filter((id) => id !== s.id));
  });
  step({ stage: "build" });

  const names = sources.flatMap((s) => readOf(s)?.names ?? []);
  const outside = sources.filter((s) => s.use === "outside" && !s.unread).map((s) => s.title);
  say(`読んだ: 言えること ${claims.filter((c) => c.status !== "unknown").length} 件${outside.length ? `。職場について書いた物なので、中には入れず、困りごとだけを一覧に出す: ${outside.join("、")}` : ""}`);

  const inside = new Set(sources.filter((s) => s.use === "inside" && !s.unread).map((s) => s.id));
  const usable = claims.filter((c) => c.kind !== "trouble" && (c.by === "person" || (c.from.length > 0 && c.from.every((f) => inside.has(f.source)))));
  const real = fakeNames(names, [...texts.values()], readObject<Record<string, string>>(at("names.json")));
  const mask = masker(real);
  put(at("names.json"), JSON.stringify(real, null, 2));
  say(`確かめた: 事実 ${claims.filter((c) => c.status === "fact").length}・推測 ${claims.filter((c) => c.status === "guess").length}・不明 ${claims.filter((c) => c.status === "unknown").length}`);
  if (!usable.some((c) => c.kind === "task")) throw new IntakeError("no_task", `仕事が 1 つも読み取れないので、職場を作れない。仕事の進め方か、やり取りの記録を足す${sources.some((s) => s.use === "outside") ? `（職場について書いた物として外した資料: ${sources.filter((s) => s.use === "outside" && !s.unread).map((s) => s.title).join("、")}。職場で使う物なら ${path.relative(process.cwd(), at("sources.jsonl"))} の use を inside にし、fixed に ["use"] を足して、もう一度）` : ""}`);

  // 決まり・様式は原文のまま共有フォルダーへ。やり取りの控えは、届く連絡の元にするだけで置かない
  const shown = sources.filter((s) => inside.has(s.id)).map((s) => ({ source: s, text: mask(texts.get(s.id)!), path: mask(s.title), shared: s.type === "file" }));
  const input = { sources: shown.map((x) => ({ id: x.source.id, title: x.path, date: x.source.date, type: x.source.type, text: x.text, shared: x.shared })), claims: usable.map((c) => ({ id: c.id, kind: c.kind, text: mask(c.text) })), date: DEFAULT_DATE };
  sent("組み立てる", [...inside], input.sources.reduce((n, s) => n + s.text.length, 0) + input.claims.reduce((n, c) => n + c.text.length, 0));
  const papers = shown.filter((x) => x.shared);
  let made!: ReturnType<typeof assemble>;
  const draft = await buildOffice(llm, input, account, (d) => void (made = assemble(d, papers)));

  // 事実と言えるのは、確かめた引用だけから言える項目
  const facts = new Map(usable.filter((c) => c.status === "fact").map((c) => [c.id, c]));
  const quotesOf = (ids: string[]) => ids.flatMap((id) => facts.get(id) ?? []).flatMap((c) => (c.from.length ? c.from.map((f) => mask(f.quote)) : [mask(c.text)]));
  const ask = Object.entries(itemsOf(made.world, made.scenario)).flatMap(([k, text]) => {
    const g = made.grounds[k];
    return g && !g.given && quotesOf(g.from).length ? [{ key: text, text, quotes: quotesOf(g.from), ids: g.from.flatMap((id) => facts.get(id)?.from.map((f) => f.source) ?? []) }] : [];
  });
  const ok = await said(ask);
  // 留守は推測で入れない。資料から言えないものは、その人の出入りごと外す
  const away = (e: Scenario["events"][number]) => e.action.kind === "absence" || e.action.kind === "return";
  const all = itemsOf(made.world, made.scenario);
  const unsaid = new Set(made.scenario.events.flatMap((e, i) => (away(e) && !(ok.get(all[`events[${i}]`]) && ok.get(all[`events[${i}].at`])) ? [String((e.action as Record<string, unknown>).actor)] : [])));
  if (unsaid.size) made = assemble({ ...draft, events: draft.events.filter((e) => e.kind === "mail" || !unsaid.has(e.to[0])) }, papers);
  const { world, scenario, grounds } = made, items = itemsOf(world, scenario);
  const basis: Record<string, Basis> = {};
  for (const [key, text] of Object.entries(items)) {
    const g = grounds[key];
    if (!g) continue;
    const fact = g.given || ok.get(text) === true;
    basis[key] = fact ? { text, status: "fact", from: g.given ? g.from : g.from.filter((id) => facts.has(id)), by: "ai" } : { text, status: "guess", from: g.from, why: g.guess || (g.from.length ? "元の文だけからは言えない" : ""), by: "ai" };
  }
  const { missing } = checkBasis(items, basis, false);
  if (missing.length) throw new IntakeError("ungrounded", `根拠の無い項目がある: ${missing.join("、")}`);
  const yaml = { world: stringify(world), scenario: stringify(scenario) };
  const text = `${JSON.stringify([world, scenario])}`.replace(/\\n/g, "\n");
  const leaked = leaks(claims, sources, texts, text).concat(leaks(claims.map((c) => ({ ...c, from: c.from.map((f) => ({ ...f, quote: mask(f.quote) })) })), sources, new Map([...texts].map(([k, v]) => [k, mask(v)])), text));
  if (leaked.length) throw new IntakeError("leak", `職場について書いた資料の困りごとが、職場の中に入った: ${[...new Set(leaked.map((c) => c.id))].join("、")}`);
  if (mask(text) !== text) throw new IntakeError("name_left", "実在の名前が職場に残った。もう一度取り込む");

  const title = new Map(sources.map((s) => [s.id, mask(s.title)]));
  const paper: PaperReport = {
    name: path.basename(dir),
    troubles: [
      ...claims.filter((c) => c.kind === "trouble" && c.from.length).map((c) => ({ id: c.id, text: mask(c.text), status: c.status, about: sources.find((s) => s.id === c.from[0].source)?.about ?? "own", from: c.from.map((f) => ({ ...f, quote: mask(f.quote), title: title.get(f.source)! })) })),
      ...draft.conflicts.map((x, i) => ({ id: `x${i + 1}`, text: x.text, status: "fact" as const, about: "own" as const, conflict: true, claims: x.from, from: claims.filter((c) => x.from.includes(c.id)).flatMap((c) => c.from).map((f) => ({ ...f, quote: mask(f.quote), title: title.get(f.source)! })) })).filter((x) => x.from.length > 1),
    ],
    guesses: [
      ...scenario.events.flatMap((e, i) => {
        const parts = [basis[`events[${i}]`], basis[`events[${i}].at`]], a = e.action as { subject?: string; from_name?: string };
        if (parts.every((b) => b.status === "fact")) return [];
        return [{ path: parts[0].status === "guess" ? `events[${i}]` : `events[${i}].at`, event: e.id, ...(a.subject ? { subject: a.subject } : {}), text: `${e.at} の「${a.subject ?? e.action.kind}」`, ask: parts[0].status === "fact" ? `「${a.subject}」のような連絡は、何時ごろ届きますか。` : `「${a.subject}」のような連絡は、実際に届きますか。だれから、何時ごろ、どんな中身ですか。` }];
      }),
      ...draft.files.flatMap((f, i) => (basis[`services.${SHARED}.files[${papers.length + i}]`].status === "fact" ? [] : [{ path: `services.${SHARED}.files[${papers.length + i}]`, file: f.path, text: `書類「${f.path}」`, ask: `「${f.path}」にあたる書類は、実際にありますか。どんな欄がありますか。` }])),
      ...world.actors.flatMap((a, i) => (basis[`actors[${i}].goal`].status === "fact" ? [] : [{ path: `actors[${i}].goal`, actor: a.id, text: `${a.name}の仕事の中身`, ask: `${a.name}の仕事は「${a.goal}」で合っていますか。` }])),
    ],
    cannot: draft.cannot,
  };
  put(at("world.yaml"), yaml.world);
  put(at("scenario.yaml"), yaml.scenario);
  put(at("basis.json"), JSON.stringify(basis, null, 2));
  put(at("paper.json"), JSON.stringify(paper, null, 2));
  usage.wall_ms = Date.now() - t0;
  const n = (s: string) => Object.values(basis).filter((b) => b.status === s).length;
  say(`職場を作った: 人 ${world.actors.length}・連絡 ${scenario.events.length}・書類 ${papers.length + draft.files.length}。項目の根拠: 事実 ${n("fact")}・推測 ${n("guess")}（${path.relative(process.cwd(), dir)}）`);
  return { dir, world, scenario, sources, claims, basis, paper, llm: usage };
}

/** World の隣に根拠があれば、読み込むときに確かめる。人が直した項目は根拠を「人」に書き換え、根拠の無い項目があれば止める。 */
export function checkIntakeWorld(worldFile: string, world: World, scenario: Scenario): PaperReport | null {
  const dir = path.dirname(path.resolve(worldFile)), file = path.join(dir, "basis.json");
  const old = readObject<Record<string, Basis>>(file), paper = readObject<PaperReport>(path.join(dir, "paper.json"));
  if (!old || !paper) return null;
  const { basis, missing } = checkBasis(itemsOf(world, scenario), old, true);
  if (missing.length) throw new ValidationError(`根拠の無い項目がある（${file}）: ${missing.join("、")}`);
  if (JSON.stringify(basis) !== JSON.stringify(old)) put(file, JSON.stringify(basis, null, 2));
  return openGuesses(paper, basis);
}

/** 評価が終わった後に、資料の困りごとと課題を合わせる口。 */
export function matcher(o: Pick<IntakeOptions, "llm" | "model" | "provider" | "budget">) {
  return async (paper: PaperReport, issues: { id: string; title: string; note?: string }[]) => {
    const { llm } = provider(o);
    try {
      return await matchTroubles(withBudget(llm, o.budget, { throws: true }), paper.troubles, issues, () => {});
    } finally {
      if (!o.provider) llm.dispose?.();
    }
  };
}
