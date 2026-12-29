// 取り込みの置き場（.worldsim/intake/<名前>/）。資料を集める・途中の状態を読む・人の直しを入れる。ここは AI を呼ばない。
// 作る側（intake.ts）と画面は、どちらもここを通して同じファイルを見る。形は docs/artifact-schema.md §15。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseDocument } from "yaml";
import { checkBasis, fixesOf, IntakeError, itemsOf, openGuesses, originalNames, type Basis, type Claim, type Fix, type PaperReport, type Progress, type Source, type SourceField } from "./core/intake.ts";
import type { ReadResult } from "./core/intake-ask.ts";
import type { Job } from "./core/intake-jobs.ts";
import { parseClock, type Scenario, type World } from "./core/schema.ts";
import { loadScenario, loadWorld, parseScenario, parseWorld } from "./load.ts";
import { fileText, UnreadError } from "./read-text.ts";

/** 読み終えた資料の控え。said は、引用から言えるかの答え（claims と同じ並び）。 */
export interface ReadRecord extends ReadResult { sha256: string; model: string; said: boolean[] }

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
export const lines = (xs: unknown[]) => xs.map((x) => `${JSON.stringify(x)}\n`).join("");
export const readLines = <T>(file: string): T[] => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as T) : []);
export const readObject = <T>(file: string): T | undefined => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as T) : undefined);

export function intakeDir(folder: string, o: { name?: string; base?: string }): string {
  const name = o.name ?? path.basename(path.resolve(folder));
  // 置き場の外を指す名前を断る。Windows は末尾の点と空白を落とすので、... も外を指しうる
  if (!name || /[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(name)) throw new IntakeError("bad_value", `名前に使えない: ${name}`);
  return path.resolve(o.base ?? DEFAULT_BASE, name);
}

const running = (p: Progress | undefined): boolean => {
  if (p?.state !== "running" || !p.pid) return false;
  try {
    process.kill(p.pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};
export function idle(dir: string): Progress | undefined {
  const p = readObject<Progress>(path.join(dir, "progress.json"));
  if (running(p)) throw new IntakeError("busy", `取り込みの途中: ${dir}`);
  return p;
}
export const saveProgress = (dir: string, p: Progress) => put(path.join(dir, "progress.json"), JSON.stringify({ ...p, updated: new Date().toISOString() }, null, 2));

// ---- 集める ----

const FIELDS: SourceField[] = ["type", "about", "use", "date"];

/** フォルダーの資料を文字にして、置き場を作る。前からある資料は、番号と、人が決めた欄と、中身が同じなら読んで分かった欄を残す。 */
export async function gather(folder: string, dir: string, to: string | null, model: string): Promise<{ sources: Source[]; texts: Map<string, string>; progress: Progress }> {
  const root = path.resolve(folder), at = (f: string) => path.join(dir, f);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new IntakeError("no_folder", `フォルダーが無い: ${folder}`);
  const before = idle(dir), old = readLines<Source>(at("sources.jsonl"));
  const titleOf = (file: string) => path.relative(root, file).split(path.sep).join("/");
  const files = (fs.readdirSync(root, { recursive: true, withFileTypes: true }) as fs.Dirent[])
    .filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).filter((f) => !titleOf(f).split("/").some((p) => p.startsWith("."))).sort();
  const titles = new Set(files.map(titleOf));
  const texts = new Map<string, string>(), sources: Source[] = [];
  let last = Math.max(0, ...old.map((s) => Number(s.id.slice(1))));
  for (const file of files) {
    const title = titleOf(file);
    const got = await fileText(file).catch((e) => {
      if (e instanceof UnreadError) return e;
      throw e;
    });
    const sha256 = got instanceof UnreadError ? "" : createHash("sha256").update(got.bytes).digest("hex");
    // 名前だけが変わった物は、中身で前の物を探す
    const was = old.find((s) => s.title === title) ?? old.find((s) => sha256 && s.sha256 === sha256 && !titles.has(s.title) && !sources.some((x) => x.id === s.id));
    const s: Source = { id: was?.id ?? `s${++last}`, title, type: "file", at: file, got_by: "person", about: "own", use: "outside", date: null, sha256, chars: got instanceof UnreadError ? 0 : got.text.length };
    for (const f of FIELDS) if (was && (was.sha256 === sha256 || was.fixed?.includes(f))) Object.assign(s, { [f]: was[f] });
    if (was?.fixed) s.fixed = was.fixed;
    if (got instanceof UnreadError) s.unread = { code: got.code, message: got.message };
    else texts.set(s.id, got.text);
    sources.push(s);
  }
  fs.mkdirSync(at("sources"), { recursive: true });
  for (const f of fs.readdirSync(at("sources"))) if (!texts.has(f.replace(/\.txt$/, ""))) fs.unlinkSync(at(`sources/${f}`));
  for (const [id, text] of texts) put(at(`sources/${id}.txt`), text);
  put(at("sources.jsonl"), lines(sources));
  const reads = new Set(readLines<ReadRecord>(at("reads.jsonl")).filter((r) => r.model === model).map((r) => r.sha256));
  const progress: Progress = before?.state === "done" && lines(old) === lines(sources) ? { ...before, to } : {
    state: "ready", stage: "read", total: texts.size, read: sources.filter((s) => texts.has(s.id) && reads.has(s.sha256)).map((s) => s.id), reading: [],
    folder: root, to, chars: [...texts.values()].reduce((n, t) => n + t.length, 0), started: null, updated: "", pid: null,
  };
  saveProgress(dir, progress);
  return { sources, texts, progress };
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

function loadPlace(dir: string): NonNullable<IntakeState["place"]> | null {
  const at = (f: string) => path.join(dir, f);
  const old = readObject<Record<string, Basis>>(at("basis.json")), paper = readObject<PaperReport>(at("paper.json"));
  if (!old || !paper) return null;
  const { world } = loadWorld(at("world.yaml")), days = readDays(dir, world);
  if (!days.length) return null;
  const { basis, missing } = checkBasis(itemsOf(world, days), old, true);
  if (missing.length) return null;
  return { world, scenario: days[0], days, basis, paper: openGuesses(paper, basis), fixes: fixesOf(world, days, basis), edited: Object.keys(basis).length !== Object.keys(old).length || Object.values(basis).some((b) => b.by === "person") };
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
  return { name: path.basename(dir), dir, progress: p.state === "running" && !running(p) ? { ...p, state: "stopped", reading: [], pid: null } : p, sources: readLines(at("sources.jsonl")), claims: readLines(at("claims.jsonl")), jobs: readLines(at("jobs.jsonl")), place };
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
  basis[key] = { ...basis[key], status: "fact", by: "person" };
  put(at(name), String(doc));
  put(at("basis.json"), JSON.stringify(basis, null, 2));
  return readIntake(dir)!;
}

/** 推測で置いた項目を、そのままで「合っている」とする。 */
export function confirmItem(dir: string, key: string): IntakeState {
  idle(dir);
  const basis = loadPlace(dir)?.basis;
  if (!basis?.[key]) throw new IntakeError("bad_value", `項目が無い: ${key}`);
  basis[key] = { ...basis[key], status: "fact", by: "person" };
  put(path.join(dir, "basis.json"), JSON.stringify(basis, null, 2));
  return readIntake(dir)!;
}
