// 取り込みの置き場（.worldsim/intake/<名前>/）。資料を集める・途中の状態を読む・人の直しを入れる。ここは AI を呼ばない。
// 作る側（intake.ts）と画面は、どちらもここを通して同じファイルを見る。形は docs/artifact-schema.md §15。
import { createHash, type Hash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseDocument } from "yaml";
import { beating } from "./alive.ts";
import { checkBasis, fixesOf, IntakeError, itemsOf, openGuesses, originalNames, type Basis, type Claim, type Fix, type PaperReport, type Place, type Progress, type Source, type SourceField } from "./core/intake.ts";
import type { ReadResult } from "./core/intake-ask.ts";
import type { Job } from "./core/intake-jobs.ts";
import { parseClock, type Scenario, type World } from "./core/schema.ts";
import { loadScenario, loadWorld, parseScenario, parseWorld } from "./load.ts";
import { dropRepeats, joinParts, type Part } from "./read/part.ts";
import { readFile, UnreadError } from "./read-text.ts";

/** 読み終えた資料の控え。said は、引用から言えるかの答え（claims と同じ並び）。 */
export interface ReadRecord extends ReadResult { sha256: string; model: string; said: boolean[] }

/** AI が写した画像の文字の控え。ref は、資料の中のどの画像か。 */
export interface CopyRecord { sha256: string; model: string; ref: string; text: string }

/** 読んだ資料。text が null の物は、写していない画像がまだある。 */
export interface Reading { parts: Part[]; text: string | null; places: Place[] }

/** 写した文字を画像の所に入れて、文字と場所にする。まだ写していない画像があれば、text は null。 */
export function fill(parts: Part[], copied: (ref: string) => string | undefined): Reading {
  const done = parts.map((p) => (p.picture === undefined ? p : { ...p, text: copied(p.picture) }));
  if (done.some((p) => p.text === undefined)) return { parts, text: null, places: [] };
  return { parts, ...joinParts(done.map((p) => ({ ...p, text: p.picture !== undefined && p.text ? `${p.text}\n` : p.text! }))) };
}

/** 資料の文字と場所の印を、置き場に書く。印の無い種類は、文字だけ。 */
export function putText(dir: string, id: string, { text, places }: Pick<Reading, "text" | "places">): void {
  put(path.join(dir, `sources/${id}.txt`), text ?? "");
  if (places.length) put(path.join(dir, `sources/${id}.json`), JSON.stringify(places));
  else drop(path.join(dir, `sources/${id}.json`));
}
export const NO_LETTERS = { code: "picture", message: "画像に文字が見当たらない。文字にした物を入れる" } as const;

export interface IntakeState {
  name: string;
  dir: string;
  progress: Progress;
  sources: Source[];
  claims: Claim[];
  /** 資料にある仕事の全部。先に動かす順。day が null の物は、まだ動かしていない。 */
  jobs: Job[];
  /** 出来た職場。まだ無いか、手で直している途中で読めなければ null。scenario は 1 つ目の 1 日。edited: 人が直したので、作り直しでは上書きしない。 */
  place: null | { world: World; scenario: Scenario; days: Scenario[]; basis: Record<string, Basis>; paper: PaperReport; fixes: Fix[]; edited: boolean };
}

export const DEFAULT_BASE = path.join(".worldsim", "intake");

// ---- ファイル ----

/** 書きかけを読ませない。Windows では、ほかが読んでいる間は置き換えられないので、少し待つ。 */
export function put(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  for (let i = 0; ; i++) {
    try {
      return fs.renameSync(tmp, file);
    } catch (e) {
      if (i >= 50 || !["EPERM", "EACCES", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}
/** 有れば消す。rmSync は、日本語のパスで Node ごと落ちる版がある（Windows の 23.5）。 */
export function drop(file: string): void {
  if (fs.existsSync(file)) fs.unlinkSync(file);
}
export const lines = (xs: unknown[]) => xs.map((x) => `${JSON.stringify(x)}\n`).join("");
export const readLines = <T>(file: string): T[] => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as T) : []);
export const readObject = <T>(file: string): T | undefined => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as T) : undefined);

export function intakeDir(folder: string, o: { name?: string; base?: string }): string {
  const name = o.name ?? path.basename(path.resolve(folder));
  // 置き場の外を指す名前を断る。Windows は末尾の点と空白を落とすので、... も外を指しうる
  if (!name || /[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(name)) throw new IntakeError("bad_value", `名前に使えない: ${name}`);
  return path.resolve(o.base ?? DEFAULT_BASE, name);
}

const running = (dir: string, p: Progress | undefined): boolean => p?.state === "running" && beating(path.join(dir, "progress.json"), p.pid);
export function idle(dir: string): Progress | undefined {
  const p = readObject<Progress>(path.join(dir, "progress.json"));
  if (running(dir, p)) throw new IntakeError("busy", p?.stage === "build" ? "職場を作っている途中" : "資料を読み取っている途中");
  return p;
}
export const saveProgress = (dir: string, p: Progress) => put(path.join(dir, "progress.json"), JSON.stringify({ ...p, updated: new Date().toISOString() }, null, 2));

// ---- 集める ----

const FIELDS: SourceField[] = ["type", "about", "use", "date"];

/** フォルダーの資料を文字にして、置き場を作る。前からある資料は、番号と、人が決めた欄と、中身が同じなら読んで分かった欄を残す。 */
export async function gather(folder: string, dir: string, to: string | null, model: string): Promise<{ sources: Source[]; files: Map<string, Reading>; progress: Progress }> {
  const root = path.resolve(folder), at = (f: string) => path.join(dir, f);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new IntakeError("no_folder", `フォルダーが無い: ${folder}`);
  const before = idle(dir), old = readLines<Source>(at("sources.jsonl"));
  const titleOf = (file: string) => path.relative(root, file).split(path.sep).join("/");
  const found = (fs.readdirSync(root, { recursive: true, withFileTypes: true }) as fs.Dirent[])
    .filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).filter((f) => !titleOf(f).split("/").some((p) => p.startsWith("."))).sort();
  const titles = new Set(found.map(titleOf));
  const files = new Map<string, Reading>(), sources: Source[] = [];
  const copies = new Map(readLines<CopyRecord>(at("copies.jsonl")).filter((c) => c.model === model).map((c) => [`${c.sha256} ${c.ref}`, c.text]));
  let last = Math.max(0, ...old.map((s) => Number(s.id.slice(1))));
  const read: { file: string; got: UnreadError | { parts: Part[]; hash: Hash } }[] = [];
  for (const file of found) {
    const got = await readFile(file).then(({ parts, bytes }) => ({ parts, hash: createHash("sha256").update(bytes) }), (e) => {
      if (e instanceof UnreadError) return e;
      throw e;
    });
    read.push({ file, got });
  }
  const told = dropRepeats(read.flatMap(({ got }) => (got instanceof UnreadError ? [] : [got.parts])));
  let n = 0;
  for (const { file, got } of read) {
    const title = titleOf(file), parts = got instanceof UnreadError ? [] : told[n++], { text, places } = joinParts(parts);
    // 部品で読んだ物は、元のファイルが同じでも、読む文が変わることがある（ほかの資料と重なる引用を外す・読み方が良くなる）
    const sha256 = got instanceof UnreadError ? "" : (places.length ? got.hash.update(text) : got.hash).digest("hex");
    // 名前だけが変わった物は、中身で前の物を探す
    const was = old.find((s) => s.title === title) ?? old.find((s) => sha256 && s.sha256 === sha256 && !titles.has(s.title) && !sources.some((x) => x.id === s.id));
    const s: Source = { id: was?.id ?? `s${++last}`, title, type: "file", at: file, got_by: parts.some((p) => p.picture) ? "read" : "person", about: "own", use: "outside", date: null, sha256, chars: 0 };
    const now = fill(parts, (ref) => copies.get(`${sha256} ${ref}`));
    for (const f of FIELDS) if (was && (was.sha256 === sha256 || was.fixed?.includes(f))) Object.assign(s, { [f]: was[f] });
    if (was?.fixed) s.fixed = was.fixed;
    if (got instanceof UnreadError) s.unread = { code: got.code, message: got.message };
    else if (now.text === null) s.pictures = new Set(parts.flatMap((p) => (p.picture !== undefined && !copies.has(`${sha256} ${p.picture}`) ? [p.picture] : []))).size;
    else if (!now.text.trim()) s.unread = { ...NO_LETTERS };
    else s.chars = now.text.length;
    if (!s.unread) files.set(s.id, now);
    sources.push(s);
  }
  fs.mkdirSync(at("sources"), { recursive: true });
  for (const f of fs.readdirSync(at("sources"))) if (!files.has(f.replace(/\.(?:txt|json)$/, ""))) fs.unlinkSync(at(`sources/${f}`));
  for (const [id, f] of files) putText(dir, id, f);
  put(at("sources.jsonl"), lines(sources));
  const reads = new Set(readLines<ReadRecord>(at("reads.jsonl")).filter((r) => r.model === model).map((r) => r.sha256));
  const progress: Progress = before?.state === "done" && lines(old) === lines(sources) ? { ...before, to } : {
    state: "ready", stage: "read", total: files.size, read: sources.filter((s) => files.has(s.id) && !s.pictures && reads.has(s.sha256)).map((s) => s.id), reading: [],
    folder: root, to, chars: sources.reduce((n, s) => n + s.chars, 0), pictures: sources.reduce((n, s) => n + (s.pictures ?? 0), 0), started: null, updated: "", pid: null,
  };
  saveProgress(dir, progress);
  return { sources, files, progress };
}

// ---- 読む ----

/** 1 日のファイル（i は 0 から）。 */
export const dayFile = (i: number) => (i ? `scenario-${i + 1}.yaml` : "scenario.yaml");

/** 置き場にある 1 日の全部。 */
export function readDays(dir: string, world: World): Scenario[] {
  const out: Scenario[] = [];
  while (fs.existsSync(path.join(dir, dayFile(out.length)))) out.push(loadScenario(path.join(dir, dayFile(out.length)), world));
  return out;
}

/** 根拠の項目が何番目の 1 日のことか（0 から）。職場の全体のことなら null。 */
export const dayOfKey = (key: string): number | null => {
  const m = /^(?:day(\d+)\.|(?:date|start|stop)$|(?:goals|events)\[)/.exec(key);
  return m && Number(m[1] ?? 1) - 1;
};

/** いまの項目に根拠を合わせる。ファイルを手で直した項目には、そのファイルの時刻を付ける。 */
export function groundsOf(dir: string, world: World, days: Scenario[], old: Record<string, Basis>): ReturnType<typeof checkBasis> {
  // 日付を根拠に持たない前の版の置き場は、決まっていた日付を推測として移す。人の直しではないので edited にしない
  const items = itemsOf(world, days);
  for (const [key, text] of Object.entries(items)) if (/(^|\.)date$/.test(key) && !old[key]) old[key] = { text, status: "guess", from: [], why: "前の版で決まっていた日付", by: "ai" };
  const out = checkBasis(items, old, true);
  for (const [key, b] of Object.entries(out.basis)) {
    if (b === old[key]) continue;
    const day = dayOfKey(key);
    b.edited = Math.round(fs.statSync(path.join(dir, day === null ? "world.yaml" : dayFile(day)), { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
  }
  return out;
}

function loadPlace(dir: string): NonNullable<IntakeState["place"]> | null {
  const at = (f: string) => path.join(dir, f);
  const old = readObject<Record<string, Basis>>(at("basis.json")), paper = readObject<PaperReport>(at("paper.json"));
  if (!old || !paper) return null;
  const { world } = loadWorld(at("world.yaml")), days = readDays(dir, world);
  if (!days.length) return null;
  const { basis, missing } = groundsOf(dir, world, days, old);
  if (missing.length) return null;
  return { world, scenario: days[0], days, basis, paper: { ...paper, guesses: openGuesses(world, days, basis) }, fixes: fixesOf(world, days, basis), edited: Object.keys(basis).length !== Object.keys(old).length || Object.values(basis).some((b) => b.by === "person") };
}

/** 人が直した職場か。直しの途中で読めないものも、直したうちに入れる。 */
export function isEdited(dir: string): boolean {
  if (!fs.existsSync(path.join(dir, "basis.json"))) return false;
  try {
    return loadPlace(dir)?.edited ?? true;
  } catch {
    return true;
  }
}

/** 取り込みの今の状態。まだ無ければ null。途中で落ちたものは stopped にして返す。 */
export function readIntake(dir: string): IntakeState | null {
  const at = (f: string) => path.join(dir, f), p = readObject<Progress>(at("progress.json"));
  if (!p) return null;
  let place: IntakeState["place"] = null;
  try {
    place = loadPlace(dir);
  } catch {
    /* 手で直している途中 */
  }
  return { name: path.basename(dir), dir, progress: p.state === "running" && !running(dir, p) ? { ...p, state: p.adding && place ? "done" : "stopped", adding: undefined, days: undefined, reading: [], pid: null } : p, sources: readLines(at("sources.jsonl")), claims: readLines(at("claims.jsonl")), jobs: readLines(at("jobs.jsonl")), place };
}

/** 職場の人の id → 資料に書いてあった名前。手元の画面に並べて見せるためだけの物で、World・Scenario・Run の記録・AI へ送る文には入れない。 */
export const readOriginals = (s: IntakeState): Record<string, string> => originalNames(readObject<Record<string, string>>(path.join(s.dir, "names.json")) ?? {}, s.place?.world.actors ?? []);

/** 置き場にある取り込みの一覧。新しい順。 */
export function listIntakes(base = DEFAULT_BASE): IntakeState[] {
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).flatMap((e) => readIntake(path.resolve(base, e.name)) ?? []).sort((a, b) => b.progress.updated.localeCompare(a.progress.updated));
}

// ---- 人の直し ----

/** 資料と言えることの直しは、次の取り込みから効く。 */
function again(dir: string) {
  const p = idle(dir);
  if (p?.state === "done") saveProgress(dir, { ...p, state: "ready" });
}

/** 資料の「この職場 / よそ」などを決める。 */
export function setSource(dir: string, id: string, v: Partial<Pick<Source, SourceField>>): Source {
  idle(dir);
  const file = path.join(dir, "sources.jsonl"), all = readLines<Source>(file), s = all.find((x) => x.id === id);
  if (!s) throw new IntakeError("bad_value", `資料が無い: ${id}`);
  const given = FIELDS.filter((f) => v[f] !== undefined);
  for (const f of given) Object.assign(s, { [f]: v[f] });
  s.fixed = [...new Set([...(s.fixed ?? []), ...given])];
  put(file, lines(all));
  again(dir);
  return s;
}

/** 言えることを直す。id が null なら足す。人が決めたことなので、事実になる。 */
export function setClaim(dir: string, id: string | null, v: { text: string; kind?: Claim["kind"] }): Claim {
  idle(dir);
  const file = path.join(dir, "claims.jsonl"), all = readLines<Claim>(file), i = all.findIndex((c) => c.id === id), old = all[i];
  const kind = v.kind ?? old?.kind, text = v.text.trim();
  if ((id !== null && !old) || !kind || !text) throw new IntakeError("bad_value", !text ? "文が空" : id === null ? "kind が要る" : `言えることが無い: ${id}`);
  // 不明に答えたものと、足したものは、資料から来ていないので、人の番号にする
  const own = !old || old.status === "unknown";
  const next = Math.max(0, ...all.filter((c) => c.id.startsWith("p")).map((c) => Number(c.id.slice(1)))) + 1;
  const c: Claim = { id: own ? `p${next}` : old.id, kind, text, status: "fact", from: own ? [] : old.from, by: "person", ...(own || old.id.startsWith("p") ? {} : { was: old.was ?? old.text }) };
  if (old) all[i] = c;
  else all.unshift(c);
  put(file, lines(all));
  again(dir);
  return c;
}

const CLOCK = /^([01]?\d|2[0-3]):[0-5]\d$/;

/** 職場の値を 1 つ直す。すぐ world.yaml・scenario.yaml に入り、作り直しは要らない。値が同じなら「合っている」とする。 */
export function setValue(dir: string, key: string, value: string): IntakeState {
  idle(dir);
  const at = (f: string) => path.join(dir, f), now = loadPlace(dir);
  if (!now) throw new IntakeError("bad_value", "職場がまだ無い");
  const m = /^(?:(?:day(\d+)\.)?(?:(start|stop)|events\[(\d+)\]\.at)|actors\[(\d+)\]\.goal)$/.exec(key), v = value.trim();
  if (!m || !now.basis[key]) throw new IntakeError("bad_value", `ここでは直せない項目: ${key}`);
  const [, dayNo, edge, event, actor] = m, goal = actor !== undefined, day = Number(dayNo ?? 1) - 1, name = goal ? "world.yaml" : dayFile(day);
  if (goal ? !v : !CLOCK.test(v)) throw new IntakeError("bad_value", goal ? "文が空" : `時刻は 09:30 の形: ${value}`);
  const doc = parseDocument(fs.readFileSync(at(name), "utf8"));
  doc.setIn(edge ? (edge === "stop" ? ["stop", "at"] : ["start"]) : goal ? ["actors", Number(actor), "goal"] : ["events", Number(event), "at"], v);
  let { world } = now, scenario = now.days[day];
  try {
    if (goal) world = parseWorld(doc.toJS());
    else scenario = parseScenario(doc.toJS(), world);
  } catch (e) {
    throw new IntakeError("bad_value", (e as Error).message);
  }
  const start = parseClock(scenario.start), stop = parseClock(scenario.stop.at);
  if (stop <= start) throw new IntakeError("bad_value", "終わりは、始まりより後にする");
  const out = scenario.events.find((e) => e.at && (parseClock(e.at) < start || parseClock(e.at) >= stop));
  if (out) throw new IntakeError("bad_value", `${out.at} に起きることが、${scenario.start}〜${scenario.stop.at} の外になる`);
  const { basis } = checkBasis(itemsOf(world, now.days.with(day, scenario)), now.basis, true);
  basis[key] = { ...basis[key], status: "fact", by: "person", ...(basis[key].text === now.basis[key].text ? {} : { edited: Date.now() }) };
  put(at(name), String(doc));
  return saveBasis(dir, basis);
}

/** 推測で置いた項目を、そのままで「合っている」とする。 */
export function confirmItem(dir: string, key: string): IntakeState {
  idle(dir);
  const basis = loadPlace(dir)?.basis;
  if (!basis?.[key]) throw new IntakeError("bad_value", `項目が無い: ${key}`);
  basis[key] = { ...basis[key], status: "fact", by: "person" };
  return saveBasis(dir, basis);
}

function saveBasis(dir: string, basis: Record<string, Basis>): IntakeState {
  put(path.join(dir, "basis.json"), JSON.stringify(basis, null, 2));
  const state = readIntake(dir)!;
  if (state.place) put(path.join(dir, "paper.json"), JSON.stringify(state.place.paper, null, 2));
  return state;
}
