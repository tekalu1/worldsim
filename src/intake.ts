// 職場の資料のフォルダーから、模擬の職場（World・Scenario）を作る。決めごとは core/intake.ts、AI への聞き方は core/intake-ask.ts。
// 読む → 引用を確かめる → 名前を架空にする → 組み立てる → 根拠と漏れを確かめる。出来た物は .worldsim/intake/<名前>/ に残す。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stringify } from "yaml";
import { CostBudget, withBudget } from "./core/budget.ts";
import { checkBasis, checkQuotes, fakeNames, itemsOf, leaks, masker, settle, unknowns, type Basis, type Claim, type NameUse, type PaperReport, type RawClaim, type Source } from "./core/intake.ts";
import { buildOffice, isSaid, matchTroubles, readSource, type Draft } from "./core/intake-ask.ts";
import type { LlmProvider, LlmResult } from "./core/llm.ts";
import { pool } from "./core/pool.ts";
import { DEFAULT_DATE, parseClock, type Scenario, type World } from "./core/schema.ts";
import { ValidationError } from "./core/validate.ts";
import { office } from "./embed/office.ts";
import { apiKeyFromEnv } from "./llm/anthropic.ts";
import { createProvider, resolveLlmKind, type ProviderOptions } from "./llm/index.ts";
import { loadScenario, loadWorld, parseScenario, parseWorld } from "./load.ts";
import { fileText } from "./read-text.ts";

/** 使い方か資料の側の問題（直し方を 1 行で見せる）。 */
export class IntakeError extends Error {}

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

/** 1 件の長さの上限（字）。超えた資料は読まずに、理由を残す。 */
const MAX_CHARS = 60_000;
/** 1 回に読ませる長さ（字）。 */
const CHUNK_CHARS = 12_000;

async function gather(folder: string): Promise<{ sources: Source[]; texts: Map<string, string> }> {
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new IntakeError(`フォルダーが無い: ${folder}`);
  const files = (fs.readdirSync(folder, { recursive: true, withFileTypes: true }) as fs.Dirent[])
    .filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).filter((f) => !path.relative(folder, f).split(path.sep).some((p) => p.startsWith("."))).sort();
  const sources: Source[] = [], texts = new Map<string, string>();
  for (const [i, file] of files.entries()) {
    const bytes = fs.readFileSync(file), id = `s${i + 1}`;
    const s: Source = { id, title: path.relative(folder, file).split(path.sep).join("/"), type: "file", at: file, got_by: "person", about: "own", use: "outside", date: null, sha256: createHash("sha256").update(bytes).digest("hex") };
    try {
      const text = await fileText(file, bytes);
      if (!text.trim()) throw new Error("空");
      if (text.length > MAX_CHARS) throw new Error(`長すぎる（${text.length} 字。上限 ${MAX_CHARS} 字。分けて置く）`);
      texts.set(id, text);
    } catch (e) {
      s.unread = (e as Error).message;
    }
    sources.push(s);
  }
  if (!texts.size) throw new IntakeError(`読める資料が無い: ${folder}${sources.length ? `（${sources.map((s) => `${s.title}: ${s.unread}`).join("、")}）` : ""}`);
  return { sources, texts };
}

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

const readLines = <T>(file: string): T[] => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T) : []);
const lines = (xs: unknown[]) => xs.map((x) => `${JSON.stringify(x)}\n`).join("");
const readObject = <T>(file: string): T | undefined => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as T) : undefined);

/** 道具を持たない AI の口。 */
function provider(o: Pick<IntakeOptions, "llm" | "model" | "provider">): { llm: LlmProvider; to: string } {
  const model = o.model ?? "sonnet";
  if (o.provider) return { llm: o.provider, to: o.provider.name };
  const kind = resolveLlmKind(o.llm, "isolated");
  if (kind === "scripted") throw new IntakeError("資料は AI が読むので、台本（scripted）では動かない。--llm は api か cli");
  if (kind === "api" && !apiKeyFromEnv()) throw new IntakeError("Claude API の鍵がありません。環境変数 WORLDSIM_ANTHROPIC_API_KEY を設定するか、--llm cli を指定してください。");
  return { llm: createProvider({ kind: o.llm, model, profile: "isolated", timeoutMs: 600_000 }), to: `Anthropic（${kind}、${model}）` };
}

/** 前に作った職場を、人が手で直したか。 */
function editedByHand(dir: string): boolean {
  const old = readObject<Record<string, Basis>>(path.join(dir, "basis.json"));
  if (!old) return false;
  try {
    const { world } = loadWorld(path.join(dir, "world.yaml"));
    const items = itemsOf(world, loadScenario(path.join(dir, "scenario.yaml"), world));
    return Object.keys(items).length !== Object.keys(old).length || Object.entries(items).some(([k, text]) => old[k]?.text !== text || old[k].by === "person");
  } catch {
    return true; // 直しの途中で、まだ読めない
  }
}

export async function intake(folder: string, o: IntakeOptions = {}): Promise<IntakeResult> {
  const say = o.log ?? ((m: string) => console.error(m));
  const t0 = Date.now();
  const root = path.resolve(folder);
  const { sources, texts } = await gather(root);
  const dir = path.resolve(o.base ?? path.join(".worldsim", "intake"), o.name ?? path.basename(root));
  const at = (f: string) => path.join(dir, f);
  if (editedByHand(dir)) throw new IntakeError(`手で直した職場があるので、上書きしない: ${path.relative(process.cwd(), dir) || dir}。流すなら worldsim run、作り直すなら --name で別の名前にする`);
  const { llm: raw, to } = provider(o);
  const llm = withBudget(raw, o.budget, { throws: true });
  const total = [...texts.values()].reduce((n, t) => n + t.length, 0);
  say(`資料 ${texts.size} 件・${total.toLocaleString("en")} 字を ${to} へ送ります（送った記録: ${path.relative(process.cwd(), at("sent.jsonl"))}）`);
  for (const s of sources.filter((x) => x.unread)) say(`読めない: ${s.title}（${s.unread}）`);

  fs.mkdirSync(at("sources"), { recursive: true });
  for (const [id, text] of texts) fs.writeFileSync(at(`sources/${id}.txt`), text);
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
  const size = o.concurrency ?? 3;

  try {
    // 前に人が直した所は、作り直しても残す（同じ中身の資料だけ）
    const keptSources = new Map(readLines<Source>(at("sources.jsonl")).filter((s) => s.by === "person").map((s) => [s.sha256, s]));
    const jobs = [...texts].flatMap(([id, text]) => chunks(text).map((part) => ({ id, part })));
    const reads = await pool(jobs, size, async ({ id, part }) => {
      const s = sources.find((x) => x.id === id)!;
      sent("読む", [id], part.length);
      return { id, r: await readSource(llm, s.title, part, account) };
    });
    const rawClaims: RawClaim[] = [], names: NameUse[] = [];
    for (const s of sources) {
      const mine = reads.filter((x) => x.id === s.id).map((x) => x.r);
      if (!mine.length) continue;
      Object.assign(s, { type: mine[0].type, date: mine.map((r) => r.date).find(Boolean) ?? null, use: mine.some((r) => r.use === "outside") ? "outside" : "inside", about: mine.some((r) => r.about === "other") ? "other" : "own" });
      const kept = keptSources.get(s.sha256);
      if (kept) Object.assign(s, { type: kept.type, use: kept.use, about: kept.about, date: kept.date, by: "person" });
      rawClaims.push(...mine.flatMap((r) => r.claims.map((c) => ({ ...c, source: s.id }))));
      names.push(...mine.flatMap((r) => r.names));
    }
    const outside = sources.filter((s) => s.use === "outside" && !s.unread).map((s) => s.title);
    say(`読んだ: 言えること ${rawClaims.length} 件${outside.length ? `。職場について書いた物なので、中には入れず、困りごとだけを一覧に出す: ${outside.join("、")}` : ""}`);

    /** 引用だけを見て言えるか、をまとめて聞く。 */
    const said = async (pairs: { key: string; quotes: string[]; text: string; ids: string[] }[]) => {
      const out = new Map<string, boolean>();
      await pool(batches(pairs, 25), size, async (b) => {
        sent("引用を確かめる", [...new Set(b.flatMap((p) => p.ids))], b.reduce((n, p) => n + p.text.length + p.quotes.join("").length, 0));
        (await isSaid(llm, b, account)).forEach((ok, i) => out.set(b[i].key, ok));
      });
      return out;
    };
    let claims = checkQuotes(rawClaims, sources, texts);
    claims = settle(claims, await said(claims.filter((c) => c.status === "fact").map((c) => ({ key: c.id, quotes: c.from.map((f) => f.quote), text: c.text, ids: c.from.map((f) => f.source) }))));
    const byPerson = readLines<Claim>(at("claims.jsonl")).filter((c) => c.by === "person").map((c, i) => ({
      ...c, id: `p${i + 1}`,
      // 資料が増えると番号が変わるので、引用のある資料を探し直す
      from: c.from.flatMap((f) => {
        const source = [...texts].find(([, t]) => t.includes(f.quote))?.[0];
        return source ? [{ ...f, source }] : [];
      }),
    }));
    claims = [...byPerson, ...claims];
    const inside = new Set(sources.filter((s) => s.use === "inside" && !s.unread).map((s) => s.id));
    const usable = claims.filter((c) => c.kind !== "trouble" && (c.by === "person" || (c.from.length > 0 && c.from.every((f) => inside.has(f.source)))));
    claims.push(...unknowns(usable));

    const real = fakeNames(names, [...texts.values()], readObject<Record<string, string>>(at("names.json")));
    const mask = masker(real);
    fs.writeFileSync(at("names.json"), JSON.stringify(real, null, 2));
    fs.writeFileSync(at("sources.jsonl"), lines(sources));
    fs.writeFileSync(at("claims.jsonl"), lines(claims));
    say(`確かめた: 事実 ${claims.filter((c) => c.status === "fact").length}・推測 ${claims.filter((c) => c.status === "guess").length}・不明 ${claims.filter((c) => c.status === "unknown").length}`);
    if (!usable.some((c) => c.kind === "task")) throw new IntakeError(`仕事が 1 つも読み取れないので、職場を作れない。仕事の進め方か、やり取りの記録を足す${sources.some((s) => s.use === "outside") ? `（職場について書いた物として外した資料: ${sources.filter((s) => s.use === "outside" && !s.unread).map((s) => s.title).join("、")}。職場で使う物なら ${path.relative(process.cwd(), at("sources.jsonl"))} の use を inside に、by を person にして、もう一度）` : ""}`);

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
    if (missing.length) throw new IntakeError(`根拠の無い項目がある: ${missing.join("、")}`);
    const yaml = { world: stringify(world), scenario: stringify(scenario) };
    const text = `${JSON.stringify([world, scenario])}`.replace(/\\n/g, "\n");
    const leaked = leaks(claims, sources, texts, text).concat(leaks(claims.map((c) => ({ ...c, from: c.from.map((f) => ({ ...f, quote: mask(f.quote) })) })), sources, new Map([...texts].map(([k, v]) => [k, mask(v)])), text));
    if (leaked.length) throw new IntakeError(`職場について書いた資料の困りごとが、職場の中に入った: ${[...new Set(leaked.map((c) => c.id))].join("、")}`);
    if (mask(text) !== text) throw new IntakeError("実在の名前が職場に残った。もう一度取り込む");

    const title = new Map(sources.map((s) => [s.id, mask(s.title)]));
    const paper: PaperReport = {
      troubles: [
        ...claims.filter((c) => c.kind === "trouble" && c.from.length).map((c) => ({ id: c.id, text: mask(c.text), status: c.status, about: sources.find((s) => s.id === c.from[0].source)?.about ?? "own", from: c.from.map((f) => ({ ...f, quote: mask(f.quote), title: title.get(f.source)! })) })),
        ...draft.conflicts.map((x, i) => ({ id: `x${i + 1}`, text: x.text, status: "fact" as const, about: "own" as const, conflict: true, from: claims.filter((c) => x.from.includes(c.id)).flatMap((c) => c.from).map((f) => ({ ...f, quote: mask(f.quote), title: title.get(f.source)! })) })).filter((x) => x.from.length > 1),
      ],
      guesses: [
        ...scenario.events.flatMap((e, i) => {
          const parts = [basis[`events[${i}]`], basis[`events[${i}].at`]], a = e.action as { subject?: string; from_name?: string };
          if (parts.every((b) => b.status === "fact")) return [];
          return [{ event: e.id, ...(a.subject ? { subject: a.subject } : {}), text: `${e.at} の「${a.subject ?? e.action.kind}」`, ask: parts[0].status === "fact" ? `「${a.subject}」のような連絡は、何時ごろ届きますか。` : `「${a.subject}」のような連絡は、実際に届きますか。だれから、何時ごろ、どんな中身ですか。` }];
        }),
        ...draft.files.flatMap((f, i) => (basis[`services.${SHARED}.files[${papers.length + i}]`].status === "fact" ? [] : [{ file: f.path, text: `書類「${f.path}」`, ask: `「${f.path}」にあたる書類は、実際にありますか。どんな欄がありますか。` }])),
      ],
      cannot: draft.cannot,
    };
    fs.writeFileSync(at("world.yaml"), yaml.world);
    fs.writeFileSync(at("scenario.yaml"), yaml.scenario);
    fs.writeFileSync(at("basis.json"), JSON.stringify(basis, null, 2));
    fs.writeFileSync(at("paper.json"), JSON.stringify(paper, null, 2));
    usage.wall_ms = Date.now() - t0;
    const n = (s: string) => Object.values(basis).filter((b) => b.status === s).length;
    say(`職場を作った: 人 ${world.actors.length}・連絡 ${scenario.events.length}・書類 ${papers.length + draft.files.length}。項目の根拠: 事実 ${n("fact")}・推測 ${n("guess")}（${path.relative(process.cwd(), dir)}）`);
    return { dir, world, scenario, sources, claims, basis, paper, llm: usage };
  } finally {
    if (!o.provider) raw.dispose?.();
  }
}

/** World の隣に根拠があれば、読み込むときに確かめる。人が直した項目は根拠を「人」に書き換え、根拠の無い項目があれば止める。 */
export function checkIntakeWorld(worldFile: string, world: World, scenario: Scenario): PaperReport | null {
  const dir = path.dirname(path.resolve(worldFile)), file = path.join(dir, "basis.json");
  const old = readObject<Record<string, Basis>>(file), paper = readObject<PaperReport>(path.join(dir, "paper.json"));
  if (!old || !paper) return null;
  const { basis, missing } = checkBasis(itemsOf(world, scenario), old, true);
  if (missing.length) throw new ValidationError(`根拠の無い項目がある（${file}）: ${missing.join("、")}`);
  if (JSON.stringify(basis) !== JSON.stringify(old)) fs.writeFileSync(file, JSON.stringify(basis, null, 2));
  // 人が決めた連絡は、もう推測ではない
  const settled = new Set(scenario.events.filter((_, i) => [basis[`events[${i}]`], basis[`events[${i}].at`]].every((b) => !b || b.status === "fact")).map((e) => e.id));
  return { ...paper, guesses: paper.guesses.filter((g) => !g.event || !settled.has(g.event)) };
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
