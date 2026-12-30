// 職場の資料のフォルダーから、模擬の職場（World・Scenario）を作る。決めごとは core/intake.ts、AI への聞き方は core/intake-ask.ts、置き場は intake-store.ts。
// 資料ごとに読む → 引用を確かめる → 名前を架空にする → 仕事の一覧を作る → 1 日ごとに、組み立てて根拠と漏れを確かめる。
// 1 回に AI へ渡す量は、どの段でも資料の長さに比例させない。読み終えた資料と仕事の一覧は控えを残すので、止めても続きから始められる。
import fs from "node:fs";
import path from "node:path";
import { stringify } from "yaml";
import { CostBudget, withBudget } from "./core/budget.ts";
import { checkBasis, checkQuotes, dayKey, fakeNames, hasSurname, IntakeError, itemsOf, leaks, locate, masker, namesake, openGuesses, settle, unknowns, type Basis, type Claim, type PaperReport, type PaperTrouble, type Place as Where, type Progress, type RawClaim, type Source } from "./core/intake.ts";
import { buildOffice, checkPlacements, copyPicture, findJobs, isSaid, matchTroubles, OTHER, readSource, sameJobs, sortClaims, splitJobs, type Draft } from "./core/intake-ask.ts";
import { DAY_CHARS, nextDay, pagesOf, pick, rankJobs, type Job, type Page, type Sorted } from "./core/intake-jobs.ts";
import { NoAnswerError } from "./core/judge-json.ts";
import type { LlmProvider, LlmResult } from "./core/llm.ts";
import { pool } from "./core/pool.ts";
import { DEFAULT_DATE, nextWeekday, parseClock, weekdayOf, type Scenario, type World } from "./core/schema.ts";
import { ValidationError } from "./core/validate.ts";
import { beat } from "./alive.ts";
import { office } from "./embed/office.ts";
import { gate } from "./gate.ts";
import { dayFile, drop, fill, gather, groundsOf, idle, intakeDir, isEdited, lines, NO_LETTERS, put, putText, readDays, readIntake, readLines, readObject, saveProgress, type CopyRecord, type IntakeState, type Reading, type ReadRecord } from "./intake-store.ts";
import { apiKeyFromEnv } from "./llm/anthropic.ts";
import { createProvider, resolveLlmKind, type ProviderOptions } from "./llm/index.ts";
import { parseScenario, parseWorld } from "./load.ts";
import { readPicture, UnreadError } from "./read-text.ts";

export interface IntakeOptions {
  /** .worldsim/intake/ の下の名前。省くとフォルダーの名前。 */
  name?: string;
  /** 置き場の親。省くと .worldsim/intake。 */
  base?: string;
  llm?: ProviderOptions["kind"];
  model?: string;
  concurrency?: number;
  /** 作る 1 日の数の上限。省くと、短い資料は 1、長い資料は DAYS。入らなかった仕事は、まだ動かしていない仕事として残る。 */
  days?: number;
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
  /** 1 つ目の 1 日。 */
  scenario: Scenario;
  /** 全部の 1 日。 */
  days: Scenario[];
  jobs: Job[];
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

/** 人のアドレスは、所属ごとに分ける。職場と同じ会社・団体（空）は example.test、ほかはその下。 */
const mailOf = (id: string, org: string) => `${id}@${org ? `${org}.` : ""}example.test`;
/** アドレス → [全体, id, 所属]。 */
const fromMail = (mail: string) => /^([^@]+)@(?:(.+)\.)?example\.test$/.exec(mail);
const actorMail = (w: World, a: World["actors"][number]) => w.infrastructure.workstations[a.workstation].mail!;
const SHARED = "shared";

/** 1 日に入れる仕事の数と、長い資料で作る 1 日の数。1 日の試行は 1 本 15〜25 分・AI 100 回ほどなので、3 日を並べて走らせて 30 分で終わる量。 */
export const JOBS_A_DAY = 6;
export const DAYS = 3;
/** もう居る人に、別の 1 日の仕事を足すときの書き出し。人の goal は、どの日でも変えない。 */
const DUTY = "受け持ち: ";

type Ground = { from: string[]; guess: string; given?: boolean };
interface Place { world: World; days: Scenario[]; basis: Record<string, Basis> }
type Person = Draft["people"][number];
const personOf = (p: Person) => ({ id: p.id, name: p.name, role: p.role, goal: p.goal.text, behavior: p.waits ? ("reactive" as const) : ("active" as const), mail: mailOf(p.id, p.org), knowledge: p.knows.map((k) => k.text) });
const sharedFiles = (w: World) => (w.infrastructure.services[SHARED] as unknown as { files: { path: string; content?: string }[] } | undefined)?.files ?? [];

function noTwice(files: { path: string }[]) {
  const twice = files.find((f, i) => files.findIndex((x) => x.path === f.path) !== i);
  if (twice) throw new Error(`files の ${twice.path} は、もう共有フォルダーにある`);
}

/** 下書きから、新しい World と、項目ごとの根拠（確かめる前）を作る。 */
function newWorld(d: Draft, pages: Page[]): { world: World; grounds: Record<string, Ground> } {
  const papers = pages.map((p) => ({ path: p.path, content: p.text }));
  const files = [...papers, ...d.files.map(({ path, content }) => ({ path, content }))];
  noTwice(files);
  const world = parseWorld(office({ name: d.name, introduce: true, rooms: { office: d.place.name }, services: { mail: { kind: "mailpit" }, [SHARED]: { kind: "shared_folder", files } }, people: d.people.map(personOf) }));
  const grounds: Record<string, Ground> = { "topology.locations[0]": d.place };
  d.people.forEach((p, i) => ground(grounds, i, p, world.actors[i].initial_knowledge.length));
  pages.forEach((p, i) => (grounds[`services.${SHARED}.files[${i}]`] = { from: [p.source.id], guess: "", given: true }));
  d.files.forEach((f, i) => (grounds[`services.${SHARED}.files[${papers.length + i}]`] = f));
  return { world, grounds };
}

/** 新しい人 1 人の根拠。知っていることの始めの分は、部屋とアドレスから自動で付いたもの。 */
function ground(grounds: Record<string, Ground>, i: number, p: Person, known: number) {
  grounds[`actors[${i}]`] = p;
  grounds[`actors[${i}].goal`] = p.goal;
  const auto = known - p.knows.length;
  for (let k = 0; k < auto; k++) grounds[`actors[${i}].initial_knowledge[${k}]`] = { from: [], guess: "全員が 1 つの部屋に居て、メールと共有フォルダーを使えるとした" };
  p.knows.forEach((x, k) => (grounds[`actors[${i}].initial_knowledge[${auto + k}]`] = x));
}

/** もうある World に、別の 1 日に要る人・知っていること・書類を足す。前からある物は変えず、並びの後ろに足す。 */
function moreWorld(was: World, d: Draft): { world: World; grounds: Record<string, Ground> } {
  const clash = d.people.find((p) => was.actors.some((a) => (a.id === p.id) !== (a.name === p.name)));
  if (clash) throw new Error(`${clash.name}（${clash.id}）は、もう居る人と id か名前が食い違う。もう居る人は、同じ id と名前で書く`);
  const world = structuredClone(was), grounds: Record<string, Ground> = {}, shared = sharedFiles(world), n = shared.length;
  shared.push(...d.files.map(({ path, content }) => ({ path, content })));
  noTwice(shared);
  d.files.forEach((f, i) => (grounds[`services.${SHARED}.files[${n + i}]`] = f));
  const rooms = Object.fromEntries(was.topology.locations.map((l) => [l.id, l.name]));
  const old = was.actors.map((a) => ({ id: a.id, name: a.name, role: a.role, goal: a.goal, room: was.infrastructure.workstations[a.workstation].location, mail: actorMail(was, a) }));
  const fresh = d.people.filter((p) => !was.actors.some((a) => a.id === p.id));
  const [before, after] = [old, [...old, ...fresh.map(personOf)]].map((people) => office({ name: was.name, introduce: true, rooms, people }));
  world.actors.forEach((a, i) => {
    // 部屋とアドレスの知識は、人が増えた分だけ書き直す
    a.initial_knowledge = a.initial_knowledge.map((k) => after.actors[i].initial_knowledge![before.actors[i].initial_knowledge!.indexOf(k)] ?? k);
    const p = d.people.find((x) => x.id === a.id);
    for (const k of p ? [{ ...p.goal, text: DUTY + p.goal.text }, ...p.knows] : []) {
      if (a.initial_knowledge.includes(k.text)) continue;
      grounds[`actors[${i}].initial_knowledge[${a.initial_knowledge.length}]`] = k;
      a.initial_knowledge.push(k.text);
    }
  });
  const add = after.actors.slice(old.length);
  fresh.forEach((p, i) => ground(grounds, old.length + i, p, add[i].initial_knowledge!.length));
  return { grounds, world: parseWorld({ ...world, actors: [...world.actors, ...add], infrastructure: { ...world.infrastructure, workstations: { ...after.infrastructure.workstations, ...world.infrastructure.workstations } } }) };
}

/** 回り続ける 1 日を止める守り。ふつうの 1 日では届かない所に置く。 */
const LIMITS = { max_llm_calls: 600, max_cost_usd: 2, max_steps_per_actor: 200, max_wall_minutes: 90 };

/** 下書きから World と 1 日分の Scenario と、項目ごとの根拠（確かめる前）を作る。もうある職場には、次の 1 日を足す。 */
function assemble(d: Draft, pages: Page[], names: { fakes: string[]; written: string[] }, was: Place | undefined, candidate: string): { world: World; day: Scenario; grounds: Record<string, Ground> } {
  const { world, grounds } = was ? moreWorld(was.world, d) : newWorld(d, pages);
  const ids = new Map(world.actors.map((p) => [p.id, actorMail(world, p)])), n = was?.days.length ?? 0, key = dayKey(n);
  const guests = d.events.filter((e) => e.kind === "mail" && !ids.has(e.sender)), orgs = new Map(guests.map((e) => [e.sender, e.sender_org]));
  const addr = (who: string) => ids.get(who) ?? mailOf(who.toLowerCase().replace(/[^a-z0-9]+/g, "") || "guest", orgs.get(who) ?? "guest");
  for (const e of guests) {
    if (orgs.get(e.sender) !== e.sender_org) throw new Error(`${e.sender} の sender_org が、連絡によって違う`);
    const same = namesake(e, world.actors, names.fakes, names.written);
    if (same) throw new Error(`「${e.subject}」の差出人が、職場の人 ${same} と同じ名字を名乗っている。別人と分かるように、sender_name・本文・署名から名字を外し、所属と役割で書く`);
  }
  // 前に連絡をくれた人が、この 1 日から職場の人になるなら、同じアドレスにする
  if (was) for (const p of d.people.filter((x) => !was.world.actors.some((a) => a.id === x.id))) for (const o of outsidersOf(was)) {
    const same = o.org === p.org && hasSurname(o.name, p.name.split(/\s+/)[0]);
    if (same !== (o.id === p.id && o.org === p.org)) throw new Error(same ? `${p.name} は、前に連絡をくれた ${o.name}。id は ${o.id} にする` : `id ${o.id} は、前に連絡をくれた ${o.name} の物。${p.name} には、別の id を付ける`);
  }
  if (weekdayOf(d.date.at) !== d.date.weekday) throw new Error(`date.weekday は ${d.date.at} の曜日（${weekdayOf(d.date.at)}）と合わない。カレンダーで確かめて直す`);
  if (d.date.at !== candidate && !d.date.from.length) throw new Error(`候補の日（${candidate}）と違う日にするときは、date.from にその日にする根拠の番号を付ける`);
  const start = parseClock(d.start.at), stop = parseClock(d.stop.at);
  if (stop <= start) throw new Error("stop は start より後にする");
  const events = [...d.events].sort((a, b) => parseClock(a.time.at) - parseClock(b.time.at));
  for (const e of events) {
    if (parseClock(e.time.at) < start || parseClock(e.time.at) >= stop) throw new Error(`連絡の時刻 ${e.time.at} が、仕事の時間の外`);
    const stranger = e.to.find((t) => !ids.has(t));
    if (stranger !== undefined || !e.to.length) throw new Error(`events の to は people の id で書く: ${stranger ?? "空"}`);
  }
  if (!events.some((e) => e.kind === "mail") && world.actors.every((a) => a.behavior === "reactive")) throw new Error("仕事を始める連絡も、自分から動く人も無い");
  const tasks = d.tasks.map((t) => ({ t, when: { ...(t.done.sender ? { from: addr(t.done.sender) } : {}), ...(t.done.to ? { to: addr(t.done.to) } : {}), ...(t.done.words.filter(Boolean).length ? { body_contains: t.done.words.filter(Boolean) } : {}) } })).filter((x) => Object.keys(x.when).length);
  const day = parseScenario(
    {
      name: n ? `${world.name}（${n + 1} つ目の 1 日）` : world.name,
      date: d.date.at,
      start: d.start.at,
      stop: { at: d.stop.at },
      goals: tasks.map(({ t, when }) => ({ name: t.name, when: { message_exists: when } })),
      events: events.map((e, i) => ({
        id: `${n ? `d${n + 1}` : ""}e${i + 1}`,
        type: e.kind === "mail" ? "external" : "state_change",
        at: e.time.at,
        action: e.kind === "mail" ? { kind: "mail", from: addr(e.sender), from_name: world.actors.find((p) => p.id === e.sender)?.name ?? (e.sender_name || e.sender), to: e.to.map(addr), subject: e.subject, body: e.body } : { kind: e.kind, actor: e.to[0] },
      })),
      limits: LIMITS,
    },
    world,
  );
  grounds[`${key}date`] = d.date;
  grounds[`${key}start`] = d.start;
  grounds[`${key}stop`] = d.stop;
  tasks.forEach(({ t }, i) => (grounds[`${key}goals[${i}]`] = t));
  events.forEach((e, i) => {
    grounds[`${key}events[${i}]`] = e;
    grounds[`${key}events[${i}].at`] = e.time;
  });
  return { world, day, grounds };
}

/** 前の 1 日に連絡をくれた、職場に居ない人。 */
function outsidersOf({ world, days }: Place) {
  const mails = new Set(world.actors.map((a) => actorMail(world, a)));
  const from = new Map(days.flatMap((d) => d.events).flatMap(({ action: a }) => (a.kind === "mail" && !mails.has(String(a.from)) ? [[String(a.from), String(a.from_name ?? a.from)]] : [])));
  return [...from].flatMap(([mail, name]) => {
    const m = fromMail(mail);
    return m ? [{ id: m[1], name, org: m[2] ?? "" }] : [];
  });
}

/** 中の文を全部替える。 */
const eachText = <T>(v: T, f: (s: string) => string): T => (typeof v === "string" ? f(v) : Array.isArray(v) ? v.map((x) => eachText(x, f)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, eachText(x, f)])) : v) as T;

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

/** 進み具合を書きながら動かす。止まり方・失敗のしかたも書き残す。 */
async function working<T>(dir: string, ready: Progress, start: Pick<Progress, "stage" | "adding">, o: IntakeOptions, run: (llm: LlmProvider, to: string, step: Work["step"], progress: Progress) => Promise<T>): Promise<T> {
  const progress: Progress = { ...ready, state: "running", ...start, reading: [], started: new Date().toISOString(), pid: process.pid, studio: process.channel ? true : undefined, error: undefined, days: undefined };
  const step = (v: Partial<Progress>) => {
    Object.assign(progress, v);
    saveProgress(dir, progress);
    o.onProgress?.({ ...progress });
  };
  step({});
  const quiet = beat(path.join(dir, "progress.json"));
  let raw: LlmProvider | undefined;
  try {
    const p = provider(o);
    raw = p.llm;
    const made = await run(gate(withBudget(raw, o.budget, { throws: true }), { size: o.concurrency ?? 3, signal: o.signal, stopped: () => new IntakeError("stopped", "止めた。もう一度始めると、読み終えた所の続きから進む") }), p.to, step, progress);
    step({ state: "done", pid: null, adding: undefined });
    return made;
  } catch (e) {
    const err = e instanceof IntakeError ? e : o.budget?.exceeded ? new IntakeError("budget", o.budget.message) : e instanceof NoAnswerError ? new IntakeError("no_answer", e.message) : (e as Error);
    const code = err instanceof IntakeError ? err.code : "failed";
    // 1 日を足せなかっただけなら、前からある職場はそのまま使える
    if (start.adding) step({ ...ready, adding: undefined, days: undefined });
    else step({ reading: [], pid: null, ...(code === "stopped" ? { state: "stopped" } : { state: "failed", error: { code, message: err.message } }) });
    throw err;
  } finally {
    quiet();
    try {
      if (!o.provider) raw?.dispose?.();
    } catch (e) {
      if (!o.signal?.aborted) throw e; // 止めた直後は、終わりきっていない claude が一時フォルダーを使っていて消せないことがある
    }
  }
}

export async function intake(folder: string, o: IntakeOptions = {}): Promise<IntakeResult> {
  const place = intakeDir(folder, o);
  if (isEdited(place)) throw new IntakeError("edited", `手で直した職場があるので、上書きしない: ${path.relative(process.cwd(), place) || place}。流すなら worldsim run、作り直すなら --name で別の名前にする`);
  const { dir, sources, files, progress: ready } = await prepare(folder, o);
  return working(dir, ready, { stage: "read" }, o, async (llm, to, step, progress) => {
    const texts = new Map([...files].flatMap(([id, f]) => (f.text === null ? [] : [[id, f.text]]))), places = new Map([...files].map(([id, f]) => [id, f.places]));
    return build({ folder, dir, sources, files, texts, places, model: o.model ?? DEFAULT_MODEL, llm, to, days: o.days, say: o.log ?? ((m) => console.error(m)), step, progress });
  });
}

/** まだ動かしていない仕事を選んで、1 日分を足す。前からある 1 日と、人が直した所は変えない。 */
export async function addDay(dir: string, ids: string[], o: IntakeOptions = {}): Promise<IntakeResult> {
  idle(dir);
  const state = readIntake(dir), ready = state?.progress;
  if (!ready || !state?.place) throw new IntakeError("bad_value", `職場がまだ無い: ${dir}`);
  const bad = ids.find((id) => state.jobs.find((j) => j.id === id)?.day !== null);
  if (bad !== undefined) throw new IntakeError("bad_value", `まだ動かしていない仕事に無い: ${bad}`);
  if (!ids.length || ids.length > JOBS_A_DAY) throw new IntakeError("bad_value", `1 日に入れる仕事は 1〜${JOBS_A_DAY} 件`);
  const texts = new Map(state.sources.filter((s) => !s.unread).map((s) => [s.id, fs.readFileSync(path.join(dir, "sources", `${s.id}.txt`), "utf8")]));
  return working(dir, ready, { stage: "build", adding: ids }, o, async (llm, to, step, progress) => {
    const t0 = Date.now(), desk = deskOf({ dir, sources: state.sources, texts, model: "", llm, to, say: o.log ?? ((m) => console.error(m)), step, progress }, state.claims);
    const paper = readObject<PaperReport>(path.join(dir, "paper.json"))!;
    step({ days: { made: 0, total: 1 } });
    const made = await makeDay(desk, state.jobs.filter((j) => ids.includes(j.id)), true, state.place!);
    return finish(desk, made.place, state.jobs, paper, made.draft, t0);
  });
}

/** 言えることの一覧。読み終えた資料の分だけを、資料の順に並べる。 */
function claimsFrom(sources: Source[], texts: Map<string, string>, places: Map<string, Where[]>, readOf: (s: Source) => ReadRecord | undefined, mine: Claim[]): Claim[] {
  const found = sources.flatMap((s) => {
    const r = readOf(s);
    if (!r) return [];
    const cs = checkQuotes(r.claims.map((c): RawClaim => ({ ...c, source: s.id })), sources, texts, places);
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

interface Work { dir: string; sources: Source[]; texts: Map<string, string>; model: string; llm: LlmProvider; to: string; days?: number; say: (m: string) => void; step: (v: Partial<Progress>) => void; progress: Progress }

/** 送った物の記録と、かかった量。 */
function ledger({ dir, llm, to }: Pick<Work, "dir" | "llm" | "to">) {
  const usage = { calls: 0, cost_usd: 0, sent_chars: 0, wall_ms: 0 };
  const account = (r: LlmResult) => {
    usage.calls++;
    usage.cost_usd += r.costUsd;
  };
  /** 1 回の呼び出しで送るものを、送る前に書き残す。 */
  const sent = (what: string, ids: string[], chars: number, pictures = 0) => {
    usage.sent_chars += chars;
    fs.appendFileSync(path.join(dir, "sent.jsonl"), lines([{ at: new Date().toISOString(), to, what, sources: ids, chars, ...(pictures ? { pictures } : {}) }]));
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
  return { usage, account, sent, said };
}

/** 読む段で使う物。texts は、文字になった物だけ。 */
interface Pile extends Work { folder: string; files: Map<string, Reading>; places: Map<string, Where[]> }

/** 文字の無い画像を AI に写させる。写した物は控えに残す。写せなかった資料は、理由を付けて外し、残りを続ける。 */
async function copyPictures({ dir, sources, files, texts, places, model, llm, to, say, step }: Pile, { account, sent }: ReturnType<typeof ledger>): Promise<void> {
  const waiting = sources.filter((s) => s.pictures), file = path.join(dir, "copies.jsonl"), key = (c: Pick<CopyRecord, "sha256" | "ref">) => `${c.sha256} ${c.ref}`;
  if (!waiting.length) return;
  const copies = new Map(readLines<CopyRecord>(file).filter((c) => c.model === model).map((c) => [key(c), c.text])), failed = new Map<string, NonNullable<Source["unread"]>>();
  const todo = waiting.flatMap((s) => [...new Set(files.get(s.id)!.parts.flatMap((p) => p.picture ?? []))].map((ref) => ({ s, sha256: s.sha256, ref }))).filter((x) => !copies.has(key(x)));
  say(`画像 ${todo.length} 枚を ${to} へ送り、文字を写します`);
  let left = todo.length;
  await pool(todo, 3, async ({ s, sha256, ref }) => {
    try {
      if (failed.has(s.id)) return;
      const image = await readPicture(s.at, ref);
      sent("画像を写す", [s.id], 0, 1);
      const c: CopyRecord = { sha256, model, ref, text: await copyPicture(llm, image, account) };
      fs.appendFileSync(file, lines([c]));
      copies.set(key(c), c.text);
    } catch (e) {
      if (!(e instanceof UnreadError || e instanceof NoAnswerError)) throw e;
      failed.set(s.id, e instanceof UnreadError ? { code: e.code, message: e.message } : { code: "picture", message: "画像の文字を写せなかった。文字にした物を入れる" });
    } finally {
      step({ pictures: --left });
    }
  });
  for (const s of waiting) {
    const f = fill(files.get(s.id)!.parts, (ref) => copies.get(key({ sha256: s.sha256, ref })));
    delete s.pictures;
    if (f.text?.trim()) {
      s.chars = f.text.length;
      texts.set(s.id, f.text);
      places.set(s.id, f.places);
      putText(dir, s.id, f);
    } else {
      s.unread = failed.get(s.id) ?? { ...NO_LETTERS };
      for (const x of ["txt", "json"]) drop(path.join(dir, `sources/${s.id}.${x}`));
    }
  }
  put(path.join(dir, "sources.jsonl"), lines(sources));
  step({ total: texts.size, chars: sources.reduce((n, s) => n + s.chars, 0) });
}

async function build(job: Pile): Promise<IntakeResult> {
  const { folder, dir, sources, texts, places, model, llm, to, say, step, progress } = job;
  const t0 = Date.now(), at = (f: string) => path.join(dir, f), book = ledger(job), { usage, account, sent, said } = book;
  await copyPictures(job, book);
  if (!texts.size) throw new IntakeError("no_readable", `読める資料が無い: ${folder}${sources.length ? `（${sources.map((s) => `${s.title}: ${s.unread!.message}`).join("、")}）` : ""}`);
  const reads = new Map(readLines<ReadRecord>(at("reads.jsonl")).filter((r) => r.model === model).map((r) => [r.sha256, r]));
  const readOf = (s: Source) => (texts.has(s.id) ? reads.get(s.sha256) : undefined);
  const left = sources.filter((s) => texts.has(s.id) && !readOf(s));
  say(`資料 ${left.length} 件・${left.reduce((n, s) => n + s.chars, 0).toLocaleString("en")} 字を ${to} へ送ります${texts.size > left.length ? `。読み終えた ${texts.size - left.length} 件は読み直さない` : ""}（送った記録: ${path.relative(process.cwd(), at("sent.jsonl"))}）`);
  for (const s of sources.filter((x) => x.unread)) say(`読めない: ${s.title}（${s.unread!.message}）`);

  const mine = readLines<Claim>(at("claims.jsonl")).filter((c) => c.by === "person");
  let claims: Claim[] = [];
  /** 読み終えた分を、資料と言えることの一覧に入れる。不明は、全部読むまで分からない。 */
  const collect = (reading: string[] = []) => {
    for (const s of sources) {
      const r = readOf(s);
      if (r) for (const f of ["type", "about", "use", "date"] as const) if (!s.fixed?.includes(f)) Object.assign(s, { [f]: r[f] });
    }
    claims = claimsFrom(sources, texts, places, readOf, mine);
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

  put(at("names.json"), JSON.stringify(fakeNames(names, [...texts.values()], readObject<Record<string, string>>(at("names.json"))), null, 2));
  say(`確かめた: 事実 ${claims.filter((c) => c.status === "fact").length}・推測 ${claims.filter((c) => c.status === "guess").length}・不明 ${claims.filter((c) => c.status === "unknown").length}`);
  const desk = deskOf(job, claims, { usage, account, sent, said });
  if (!desk.usable.some((c) => c.kind === "task")) throw new IntakeError("no_task", `仕事が 1 つも読み取れないので、職場を作れない。仕事の進め方か、やり取りの記録を足す${sources.some((s) => s.use === "outside") ? `（職場について書いた物として外した資料: ${sources.filter((s) => s.use === "outside" && !s.unread).map((s) => s.title).join("、")}。職場で使う物なら ${path.relative(process.cwd(), at("sources.jsonl"))} の use を inside にし、fixed に ["use"] を足して、もう一度）` : ""}`);
  const jobs = await listJobs(desk);
  // 短い資料は 1 日で足りる。長い資料は、先に動かす仕事から何日かに分ける
  const total = Math.min(job.days ?? (desk.short ? 1 : DAYS), Math.ceil(jobs.length / JOBS_A_DAY));
  for (const f of fs.readdirSync(dir)) if (/^scenario-\d+\.yaml$/.test(f)) fs.unlinkSync(at(f));
  let made: IntakeResult | undefined;
  for (let n = 0; n < total; n++) {
    step({ days: { made: n, total } });
    const today = nextDay(jobs, JOBS_A_DAY);
    if (!today.length) break;
    try {
      const x = await makeDay(desk, today, total > 1, made && { world: made.world, days: made.days, basis: made.basis });
      made = finish(desk, x.place, jobs, made?.paper, x.draft, t0);
    } catch (e) {
      // 出来た 1 日は残す。入らなかった仕事は、まだ動かしていない仕事のまま
      if (!made || !(e instanceof NoAnswerError || (e instanceof IntakeError && ["ungrounded", "leak", "name_left"].includes(e.code)))) throw e;
      say(`${n + 1} つ目の 1 日は作れなかった: ${e.message}`);
      break;
    }
  }
  step({ days: { made: made!.days.length, total } });
  return made!;
}

/** 組み立てるのに使う物。言えることは、職場の中で回っている資料の、困りごと以外だけ。 */
function deskOf(job: Work, claims: Claim[], book = ledger(job)) {
  const { dir, sources, texts } = job;
  const inside = new Set(sources.filter((s) => s.use === "inside" && !s.unread).map((s) => s.id));
  const mask = masker(readObject<Record<string, string>>(path.join(dir, "names.json")) ?? {});
  const usable = claims.filter((c) => c.kind !== "trouble" && c.status !== "unknown" && (c.by === "person" || (c.from.length > 0 && c.from.every((f) => inside.has(f.source)))));
  const pages = sources.filter((s) => inside.has(s.id)).flatMap((s) => pagesOf(s, texts.get(s.id)!));
  return { ...job, ...book, claims, mask, usable, pages, short: [...pages, ...usable].reduce((n, x) => n + x.text.length, 0) <= DAY_CHARS };
}
type Desk = ReturnType<typeof deskOf>;

/** 1 回に分けさせる文の数。 */
const SORT_AT_ONCE = 120;
/** 文がこれより多く集まった仕事は、別の仕事が混ざっていないかを見る。1 回に見せる文の数。 */
const MIXED_FROM = 5;
const MIXED_AT_ONCE = 60;

/** 仕事の一覧を作り、先に動かす順に並べる。どの文も落とさない: 答えの無かった文は聞き直し、それでも無ければ、その文を 1 つの仕事として残す。 */
async function listJobs(desk: Desk): Promise<Job[]> {
  const { dir, llm, account, sent, mask, say } = desk, at = (f: string) => path.join(dir, f);
  const claims = desk.usable.map((c) => ({ id: c.id, kind: c.kind, text: mask(c.text), source: c.from[0]?.source }));
  const text = new Map(claims.map((c) => [c.id, c.text]));
  const jobs = readLines<Job>(at("jobs.jsonl")).map(({ id, name, who, checked }): Pick<Job, "id" | "name" | "who" | "checked"> => ({ id, name, who, checked }));
  let sorted = readLines<Sorted>(at("sorted.jsonl")).filter((s) => text.get(s.id) === s.text && s.jobs.every((j) => jobs.some((x) => x.id === j)));
  const save = () => {
    put(at("sorted.jsonl"), lines(sorted));
    put(at("jobs.jsonl"), lines(rankJobs(jobs, sorted, claims)));
  };
  const todo = (task: boolean) => claims.filter((c) => (c.kind === "task") === task && !sorted.some((s) => s.id === c.id));
  const send = (what: string, b: typeof claims) => sent(what, [...new Set(b.flatMap((c) => c.source ?? []))], b.reduce((n, c) => n + c.text.length, 0) + jobs.reduce((n, j) => n + j.name.length, 0));
  let last = Math.max(0, ...jobs.map((j) => Number(j.id.slice(1))));
  const had = jobs.length;
  const divide = async (ask: typeof claims, mixed = false) => {
    send("仕事に分ける", ask);
    const r = await findJobs(llm, jobs, ask, account, mixed);
    const id = new Map(jobs.map((j) => [j.id, j.id]));
    for (const j of r.jobs) if (r.of.some((x) => x.job === j.id)) {
      id.set(j.id, `j${++last}`);
      jobs.push({ id: `j${last}`, name: j.name, who: j.who });
    }
    for (const x of r.of) if (!sorted.some((s) => s.id === x.claim)) sorted.push({ id: x.claim, text: text.get(x.claim)!, jobs: [id.get(x.job)!] });
    save();
  };
  // 短い資料は、全部の文を 1 度に分ける。組み立てには全部を渡すので、文ごとに要る仕事を探さなくてよい
  if (desk.short) {
    const ask = [...todo(true), ...todo(false)];
    if (ask.length) await divide(ask, true);
    for (const c of todo(false)) sorted.push({ id: c.id, text: c.text, jobs: [] });
  }
  // 長い資料は、前の分で出来た仕事を見せながら、仕事の文だけを順に分ける（同じ仕事を 2 つ作らせない）
  else for (const b of batches(todo(true), SORT_AT_ONCE)) await divide(b);
  if (todo(true).length) await divide(todo(true));
  for (const c of todo(true)) {
    jobs.push({ id: `j${++last}`, name: c.text, who: [] });
    sorted.push({ id: c.id, text: c.text, jobs: [`j${last}`] });
  }
  if (!desk.short && jobs.length > had) sorted = sorted.filter((s) => claims.some((c) => c.id === s.id && c.kind === "task")); // 増えた仕事にも、前からある文を付け直す
  const other = new Set<string>();
  for (const again of [false, true]) await Promise.all(batches(todo(false).filter((c) => !other.has(c.id)), SORT_AT_ONCE).map(async (b) => {
    send("仕事に付ける", b);
    for (const x of await sortClaims(llm, jobs, b, account)) {
      if (x.jobs.includes(OTHER)) other.add(x.claim);
      else if (!sorted.some((s) => s.id === x.claim)) sorted.push({ id: x.claim, text: text.get(x.claim)!, jobs: x.jobs });
    }
    if (again) for (const c of b) if (!other.has(c.id) && !sorted.some((s) => s.id === c.id)) sorted.push({ id: c.id, text: c.text, jobs: [] });
  }));
  // 決まりの形でだけ書いてある仕事も、一覧に足す
  for (const b of batches(todo(false), SORT_AT_ONCE)) await divide(b);
  for (const c of todo(false)) sorted.push({ id: c.id, text: c.text, jobs: [] });
  save();
  // 長い資料では、1 つの仕事に別の仕事が混ざりやすい。文の多い仕事を見直して、混ざった仕事を取り出す
  const groups: { id: string; name: string; claims: typeof claims }[][] = [];
  if (!desk.short) for (const j of jobs.filter((x) => !x.checked)) {
    const mine = claims.filter((c) => sorted.some((s) => s.id === c.id && s.jobs.includes(j.id)));
    if (mine.length > MIXED_FROM) for (const part of batches(mine, MIXED_AT_ONCE)) {
      const last = groups.at(-1);
      if (last && last.reduce((n, x) => n + x.claims.length, part.length) <= MIXED_AT_ONCE) last.push({ id: j.id, name: j.name, claims: part });
      else groups.push([{ id: j.id, name: j.name, claims: part }]);
    }
  }
  await Promise.all(groups.map(async (g) => {
    send("混ざった仕事を取り出す", g.flatMap((x) => x.claims));
    const out = await splitJobs(llm, jobs, g, account), ids = out.map((x) => {
      jobs.push({ id: `j${++last}`, name: x.name, who: x.who, checked: true });
      return `j${last}`;
    });
    for (const s of sorted) {
      const to = out.flatMap((x, i) => (x.claims.includes(s.id) ? [{ from: x.from, id: ids[i] }] : []));
      if (to.length) s.jobs = s.jobs.flatMap((id) => (to.some((x) => x.from === id) ? to.filter((x) => x.from === id).map((x) => x.id) : [id]));
    }
    for (const j of jobs) if (g.some((x) => x.id === j.id)) j.checked = true;
    save();
  }));
  // 並べて取り出したので、同じ仕事が 2 度出ることがある
  if (groups.length) {
    send("同じ仕事をまとめる", []);
    for (const [keep, ...drop] of await sameJobs(llm, jobs, account)) {
      const one = jobs.find((j) => j.id === keep), more = jobs.filter((j) => j.id !== keep && drop.includes(j.id));
      if (!one) continue;
      one.who = [...new Set([one, ...more].flatMap((j) => j.who))];
      for (const s of sorted) s.jobs = [...new Set(s.jobs.map((id) => (drop.includes(id) ? keep : id)))];
      for (const j of more) jobs.splice(jobs.indexOf(j), 1);
    }
    save();
  }
  const all = readLines<Job>(at("jobs.jsonl"));
  say(`資料にある仕事: ${all.length} 種類`);
  return all;
}

/** 選んだ仕事で 1 日を組み立て、根拠と漏れを確かめる。was があれば、その職場に足す。 */
async function makeDay(desk: Desk, today: Job[], many: boolean, was?: Place): Promise<{ place: Place; draft: Draft }> {
  const { llm, claims, usable, sources, texts, mask, pages, account, sent, said } = desk;
  const hide = (p: Page): Page => ({ ...p, path: mask(p.path), text: mask(p.text) });
  const use = pick(today, usable, pages, readLines<Sorted>(path.join(desk.dir, "sorted.jsonl")));
  const latest = was?.days.map((d) => d.date ?? DEFAULT_DATE).sort().at(-1);
  const candidate = latest ? nextWeekday(latest) : DEFAULT_DATE;
  // 決まり・様式は原文のまま共有フォルダーへ。やり取りの控えは、届く連絡の元にするだけで置かない
  const papers = pages.filter((p) => p.source.type === "file").map(hide);
  const input = {
    sources: use.pages.map(hide).map((p) => ({ title: p.path, date: p.source.date, text: p.text, shared: p.source.type === "file" })),
    named: use.named.filter((p) => p.source.type === "file").map((p) => mask(p.path)),
    claims: use.claims.map((c) => ({ id: c.id, kind: c.kind, text: mask(c.text), quotes: c.from.map((f) => mask(f.quote)).filter(Boolean) })),
    jobs: today, date: candidate, many,
    ...(was ? { place: { name: was.world.name, room: was.world.topology.locations[0].name, people: was.world.actors.map((a) => ({ id: a.id, name: a.name, role: a.role, org: fromMail(actorMail(was.world, a))?.[2] ?? "", goal: a.goal, knows: a.initial_knowledge.slice(2) })), outsiders: outsidersOf(was), files: sharedFiles(was.world).map((f) => f.path).filter((f) => !papers.some((p) => p.path === f)), days: was.days.map((d) => ({ date: d.date ?? DEFAULT_DATE, weekday: weekdayOf(d.date ?? DEFAULT_DATE) })) } } : {}),
  };
  sent("組み立てる", [...new Set(use.pages.map((p) => p.source.id))], input.sources.reduce((n, s) => n + s.text.length, 0) + input.claims.reduce((n, c) => n + c.text.length + c.quotes.join("").length, 0));
  const names = { fakes: Object.values(readObject<Record<string, string>>(path.join(desk.dir, "names.json")) ?? {}), written: [...pages, ...usable].flatMap((x) => mask(x.text).split("\n")) };
  const drafts: { draft: Draft; made: ReturnType<typeof assemble>; violations: Awaited<ReturnType<typeof checkPlacements>> }[] = [];
  // 渡していない実在の名前を、AI が自分の知識で書くことがある。資料の名前と同じように替える
  await buildOffice(llm, input, account, async (d) => {
    // AI が考えた名前が、資料の実在の名前と同じことがある。そのまま替えると、その人の架空の名前になり、別の人が 1 人に重なる
    const real = [...d.people.map((p) => p.name), ...d.events.map((e) => e.sender_name)].find((n) => mask(n) !== n);
    if (real) throw new Error(`名前「${real}」は使えない。資料に出てくる名前か、ほかの名前にする`);
    const masked = eachText(d, mask);
    const made = assemble(masked, papers, names, was, candidate);
    const violations = await checkPlacements(llm, { ...masked, sources: input.sources, jobs: input.jobs, later: masked.jobs.filter((j) => j.later).map((j) => j.id), claims: input.claims }, account);
    drafts.push({ draft: masked, made, violations });
    if (violations.length && drafts.length < 3) throw new Error(`置いた日付・時刻が資料と食い違う: ${violations.map((v) => `${v.key}（${v.reason}${v.quotes.length ? `。引用: ${v.quotes.join(" / ")}` : ""}）`).join("、")}。時刻か日付を直す。どう置いても合わせられないときだけ、その項目の guess に合わせられない理由を書く`);
  }).catch((e) => {
    // 後の返事が壊れていても、組み立てと照合を済ませた候補だけは使える。
    if (!(e instanceof NoAnswerError) || !drafts.length) throw e;
  });
  const best = drafts.sort((a, b) => a.violations.length - b.violations.length)[0];
  const { draft } = best;
  let made = best.made;
  // 並べ替えや留守の除外で添字が変わるので、下書きの根拠そのものに結び付ける。
  const reasons = new Map<Ground, string>();
  for (const { key, reason } of best.violations) {
    const g = key === "date" || key === "start" || key === "stop" ? draft[key] : draft.events[Number(key.slice(6))].time;
    reasons.set(g, (reasons.get(g) ?? "資料と合わせられなかった。") + mask(reason) + "。");
  }

  // 事実と言えるのは、確かめた引用だけから言える項目
  const facts = new Map(usable.filter((c) => c.status === "fact").map((c) => [c.id, c]));
  const quotesOf = (ids: string[]) => ids.flatMap((id) => facts.get(id) ?? []).flatMap((c) => (c.from.length ? c.from.map((f) => mask(f.quote)) : [mask(c.text)]));
  const itemsNow = () => itemsOf(made.world, [...(was?.days ?? []), made.day]);
  const ok = await said(Object.entries(itemsNow()).flatMap(([k, text]) => {
    const g = made.grounds[k];
    return g && !g.given && quotesOf(g.from).length ? [{ key: text, text, quotes: quotesOf(g.from), ids: g.from.flatMap((id) => facts.get(id)?.from.map((f) => f.source) ?? []) }] : [];
  }));
  // 留守は推測で入れない。資料から言えないものは、その人の出入りごと外す
  const away = (e: Scenario["events"][number]) => e.action.kind === "absence" || e.action.kind === "return";
  const all = itemsNow(), key = dayKey(was?.days.length ?? 0);
  const unsaid = new Set(made.day.events.flatMap((e, i) => (away(e) && !(ok.get(all[`${key}events[${i}]`]) && ok.get(all[`${key}events[${i}].at`])) ? [String((e.action as Record<string, unknown>).actor)] : [])));
  if (unsaid.size) made = assemble({ ...draft, events: draft.events.filter((e) => e.kind === "mail" || !unsaid.has(e.to[0])) }, papers, names, was, candidate);
  const { world, day, grounds } = made, items = itemsNow();
  const basis: Record<string, Basis> = {};
  for (const [k, text] of Object.entries(items)) {
    const g = grounds[k];
    if (g) {
      const why = reasons.get(g);
      if (why) {
        basis[k] = { text, status: "guess", from: g.from, why, by: "ai" };
        continue;
      }
      const fact = g.given || ok.get(text) === true;
      basis[k] = fact ? { text, status: "fact", from: g.given ? g.from : g.from.filter((id) => facts.has(id)), by: "ai" } : { text, status: "guess", from: g.from, why: g.guess || (g.from.length ? "元の文だけからは言えない" : ""), by: "ai" };
    } else if (was?.basis[k]) basis[k] = { ...was.basis[k], text };
  }
  const { missing } = checkBasis(items, basis, false);
  if (missing.length) throw new IntakeError("ungrounded", `根拠の無い項目がある: ${missing.join("、")}`);
  const text = JSON.stringify([world, day]).replace(/\\n/g, "\n");
  const leaked = leaks(claims, sources, texts, text).concat(leaks(claims.map((c) => ({ ...c, from: c.from.map((f) => ({ ...f, quote: mask(f.quote) })) })), sources, new Map([...texts].map(([k, v]) => [k, mask(v)])), text));
  if (leaked.length) throw new IntakeError("leak", `職場について書いた資料の困りごとが、職場の中に入った: ${[...new Set(leaked.map((c) => c.id))].join("、")}`);
  if (mask(text) !== text) throw new IntakeError("name_left", "実在の名前が職場に残った。もう一度取り込む");
  const n = (was?.days.length ?? 0) + 1;
  for (const j of today) {
    const row = draft.jobs.find((x) => x.id === j.id)!;
    if (draft.tasks.some((t) => t.job === j.id)) {
      j.day = n;
      delete j.cannot;
      delete j.later;
    } else if (row.later) {
      j.day = null;
      delete j.cannot;
      j.later = row.cannot || "その日の曜日・日付に合わない";
    } else {
      j.cannot = row.cannot;
      delete j.later;
    }
  }
  return { place: { world, days: [...(was?.days ?? []), day], basis }, draft };
}

/** 出来た所までの職場と、課題の一覧に渡す物を書く。 */
function finish(desk: Desk, place: Place, jobs: Job[], old: PaperReport | undefined, draft: Draft, t0: number): IntakeResult {
  const { dir, sources, claims, mask, usage, say } = desk, { world, days, basis } = place, at = (f: string) => path.join(dir, f);
  const title = new Map(sources.map((s) => [s.id, mask(s.title)]));
  const quoted = (cs: Claim[]) => cs.flatMap((c) => c.from).map((f) => ({ ...f, quote: mask(f.quote), title: title.get(f.source)! }));
  const conflicts: PaperTrouble[] = (old?.troubles ?? []).filter((t) => t.conflict);
  for (const x of draft.conflicts) {
    const from = quoted(claims.filter((c) => x.from.includes(c.id)));
    if (from.length > 1 && !conflicts.some((t) => String(t.claims) === String(x.from))) conflicts.push({ id: `x${conflicts.length + 1}`, text: x.text, status: "fact", about: "own", conflict: true, claims: x.from, from });
  }
  const guess = (k: string) => basis[k]?.status === "guess";
  const files = sharedFiles(world);
  const paper: PaperReport = {
    name: path.basename(dir),
    troubles: [...claims.filter((c) => c.kind === "trouble" && c.from.length).map((c) => ({ id: c.id, text: mask(c.text), status: c.status, about: sources.find((s) => s.id === c.from[0].source)?.about ?? "own", from: quoted([c]) })), ...conflicts],
    guesses: [
      ...days.flatMap((s, n) => s.events.flatMap((e, i) => {
        const k = `${dayKey(n)}events[${i}]`, a = e.action as { subject?: string; from_name?: string };
        if (!guess(k) && !guess(`${k}.at`)) return [];
        return [{ path: guess(k) ? k : `${k}.at`, event: e.id, ...(a.subject ? { subject: a.subject } : {}), text: `${e.at} の「${a.subject ?? e.action.kind}」`, ask: guess(k) ? `「${a.subject}」のような連絡は、実際に届きますか。だれから、何時ごろ、どんな中身ですか。` : `「${a.subject}」のような連絡は、何時ごろ届きますか。` }];
      })),
      ...days.flatMap((s, n) => {
        const k = `${dayKey(n)}date`;
        return guess(k) && (days.length > 1 || s.date !== DEFAULT_DATE || basis[k].from.length || basis[k].why?.startsWith("資料と合わせられなかった")) ? [{ path: k, text: `仕事の日 ${s.date}`, ask: `仕事の日は ${s.date}（${weekdayOf(s.date ?? DEFAULT_DATE)}）で合っていますか。` }] : [];
      }),
      ...files.flatMap((f, i) => (guess(`services.${SHARED}.files[${i}]`) ? [{ path: `services.${SHARED}.files[${i}]`, file: f.path, text: `書類「${f.path}」`, ask: `「${f.path}」にあたる書類は、実際にありますか。どんな欄がありますか。` }] : [])),
      ...world.actors.flatMap((a, i) => [{ k: "goal", text: a.goal }, ...a.initial_knowledge.map((text, n) => ({ k: `initial_knowledge[${n}]`, text }))].filter((x) => x.k === "goal" || x.text.startsWith(DUTY)).flatMap(({ k, text }) => (guess(`actors[${i}].${k}`) ? [{ path: `actors[${i}].${k}`, actor: a.id, text: `${a.name}の仕事の中身`, ask: `${a.name}の仕事は「${text.replace(DUTY, "")}」で合っていますか。` }] : []))),
    ],
    cannot: [...(old?.cannot ?? []), ...draft.cannot].filter((x, i, xs) => xs.findIndex((y) => y.what === x.what) === i),
    jobs: jobs.map(({ id, name, who, day, cannot, later }) => ({ id, name, day, who: who.map(mask), ...(cannot ? { cannot } : {}), ...(later ? { later } : {}) })),
    made: days.map((_, i) => old?.made?.[i] ?? Date.now()),
  };
  put(at("world.yaml"), stringify(world));
  put(at(dayFile(days.length - 1)), stringify(days.at(-1)));
  put(at("basis.json"), JSON.stringify(basis, null, 2));
  put(at("paper.json"), JSON.stringify(paper, null, 2));
  put(at("jobs.jsonl"), lines(jobs));
  usage.wall_ms = Date.now() - t0;
  const n = (s: string) => Object.values(basis).filter((b) => b.status === s).length;
  say(`職場を作った${days.length > 1 ? `（${days.length} つ目の 1 日まで）` : ""}: 人 ${world.actors.length}・連絡 ${days.reduce((x, s) => x + s.events.length, 0)}・書類 ${files.length}・仕事 ${jobs.filter((j) => j.day !== null).length}（まだ動かしていない仕事 ${jobs.filter((j) => j.day === null).length}）。項目の根拠: 事実 ${n("fact")}・推測 ${n("guess")}（${path.relative(process.cwd(), dir)}）`);
  return { dir, world, scenario: days[0], days, jobs, sources, claims, basis, paper, llm: usage };
}

/** World の隣に根拠があれば、読み込むときに確かめる。人が直した項目は根拠を「人」に書き換え、根拠の無い項目があれば止める。nos は、流す Scenario が何番目の 1 日か。 */
export function checkIntakeWorld(worldFile: string, world: World, ...run: Scenario[]): { paper: PaperReport; nos: number[] } | null {
  const dir = path.dirname(path.resolve(worldFile)), file = path.join(dir, "basis.json");
  const old = readObject<Record<string, Basis>>(file), paper = readObject<PaperReport>(path.join(dir, "paper.json"));
  if (!old || !paper) return null;
  // 流す Scenario がどの 1 日かは、名前で分かる。ほかの 1 日の根拠は、そのまま残す
  const days = readDays(dir, world), at = run.map((x) => Math.max(0, days.findIndex((s) => s.name === x.name)));
  at.forEach((d, i) => (days[d] = run[i]));
  const { basis, missing } = groundsOf(dir, world, days, old);
  if (missing.length) throw new ValidationError(`根拠の無い項目がある（${file}）: ${missing.join("、")}`);
  if (JSON.stringify(basis) !== JSON.stringify(old)) put(file, JSON.stringify(basis, null, 2));
  return { paper: openGuesses(paper, basis), nos: at.map((d) => d + 1) };
}

/** 評価が終わった後に、資料の困りごとと課題を合わせる口。 */
export function matcher(o: Pick<IntakeOptions, "llm" | "model" | "provider" | "budget" | "signal">) {
  return async (paper: PaperReport, issues: { id: string; title: string; note?: string }[]) => {
    const { llm } = provider(o);
    try {
      return await matchTroubles(gate(withBudget(llm, o.budget, { throws: true }), { signal: o.signal }), paper.troubles, issues, () => {});
    } finally {
      if (!o.provider) llm.dispose?.();
    }
  };
}
