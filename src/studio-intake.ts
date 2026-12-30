// Studio の「資料を入れる → 読み取り → 職場 → 直す」の口。置き場を読む・直すのは intake-store.ts、集めるのは intake.ts。
// AI を呼ぶところ（始める・止める）は studio.ts が CLI を子の処理で走らせる。ここはファイルを受け取り、今の形を返すだけ。
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { IntakeError, type Claim, type Source } from "./core/intake.ts";
import { JOBS_A_DAY, prepareIntake } from "./intake.ts";
import { confirmItem, dayOfKey, intakeDir, listIntakes, readIntake, readOriginals, setClaim, setSource, setValue, type IntakeState } from "./intake-store.ts";

/** ファイルを受け取る口だけの上限。ほかの口の本文は 64KB まで。 */
export const LIMITS = { file: 50 * 1024 * 1024, total: 200 * 1024 * 1024, count: 500 };

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** 置き場の中の相対パスにする。外へ出る名前・Windows で別の物を指す名前は断る。 */
export function safeRelative(given: string): string {
  const parts = given.split("/");
  const bad = !given || given.length > 180 || parts.some((p) => !p || /^\.|[\\:*?"<>|\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p));
  if (bad) throw new HttpError(400, "使えない名前");
  return parts.join("/");
}

const filesIn = (dir: string): string[] => (fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)) : []);

/** 有れば消す。rmSync は、Windows の古い Node では、日本語を含むパスで処理ごと落ちる。 */
function unlink(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

/** その 1 日を最後に動かした（読み込んだ）時刻と Run。 */
export interface RanDay { ran_at: number; run: string }

/** 1 日ごとの、最後に直した時刻と、最後に動かした時刻。職場の全体（人の仕事など）の直しは、全部の日に付く。 */
function marksOf(place: NonNullable<IntakeState["place"]>, ran: Map<number, RanDay> | undefined) {
  const edits = Object.entries(place.basis).flatMap(([key, b]) => (b.edited === undefined ? [] : [{ day: dayOfKey(key), at: b.edited }]));
  return place.days.map((_, i) => {
    const last = ran?.get(i + 1), mine = edits.filter((e) => e.day === null || e.day === i).map((e) => e.at);
    const own = last && last.ran_at >= (place.paper.made?.[i] ?? 0) ? last : undefined; // 作り直す前の職場の Run は数えない
    return { edited_at: mine.length ? Math.max(...mine) : null, ran_at: own?.ran_at ?? null, run: own?.run ?? null };
  });
}

export function intakeApi(base: string, ranDays: () => Map<string, Map<number, RanDay>>) {
  const dirOf = (name: string): string => intakeDir(name, { name, base });
  const inputOf = (dir: string) => path.join(dir, "input");
  /** 画面から入れた物か。コマンドで作った物の資料は、人のフォルダーにあるので触らない。 */
  const own = (dir: string, s: IntakeState | null) => (s ? path.resolve(s.progress.folder) === inputOf(dir) : fs.existsSync(inputOf(dir)));
  const read = (name: string): { dir: string; s: IntakeState } => {
    const dir = dirOf(name), s = readIntake(dir);
    if (!s) throw new HttpError(404, "取り込みが無い");
    return { dir, s };
  };
  /** 入れる・外すことができる置き場。 */
  const open = (name: string): string => {
    const dir = dirOf(name), s = readIntake(dir);
    if (!own(dir, s)) throw new HttpError(fs.existsSync(dir) ? 409 : 404, "ここには入れられない");
    if (s?.progress.state === "running") throw new HttpError(409, "読み取りの途中");
    if (s?.place?.edited) throw new HttpError(409, "直した職場がある");
    return inputOf(dir);
  };
  const prepare = (dir: string, name: string, folder = inputOf(dir)) => prepareIntake(folder, { name, base, llm: "claude" });

  /** 画面に渡す形。この PC のパス・処理の番号は渡さない。 */
  function view(name: string) {
    const { dir, s } = read(name), p = s.progress;
    const hide = (t: string) => t.replaceAll(p.folder, "資料").replaceAll(dir, name);
    return {
      name: s.name, own: own(dir, s), state: p.state, stage: p.stage, total: p.total, read: p.read, reading: p.reading, to: p.to, chars: p.chars,
      error: p.error ? { code: p.error.code, message: hide(p.error.message) } : null,
      sources: s.sources.map(({ at: _at, sha256: _sha, ...x }) => x),
      claims: s.claims,
      // names は人の id → 資料の中の名前で、world には混ぜない
      place: s.place && { world: s.place.world, names: readOriginals(s), days: s.place.days, basis: s.place.basis, paper: s.place.paper, fixes: s.place.fixes, edited: s.place.edited, day_marks: marksOf(s.place, ranDays().get(s.name)) },
    };
  }

  /** 一覧の 1 行。 */
  const list = () => {
    const ran = ranDays();
    return listIntakes(base).map((s) => ({
      name: s.name, title: s.place?.world.name ?? null, state: s.progress.state, read: s.progress.read.length, total: s.progress.total, files: s.sources.length,
      own: own(s.dir, s), updated: Date.parse(s.progress.updated), days: s.place ? marksOf(s.place, ran.get(s.name)).map((m, i) => ({ name: s.place!.days[i].name, ...m })) : [],
    }));
  };

  function create(): { name: string } {
    const stem = `ui-${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-")}`;
    let name = stem;
    for (let n = 2; fs.existsSync(dirOf(name)); n++) name = `${stem}-${n}`;
    fs.mkdirSync(inputOf(dirOf(name)), { recursive: true });
    return { name };
  }

  /** ファイルを 1 つ受け取る。本文は生のまま。書き終わるまで、置き場には見えない。 */
  async function receive(name: string, given: string, req: http.IncomingMessage) {
    const input = open(name), rel = safeRelative(given), file = path.join(input, rel);
    const others = filesIn(input).filter((f) => f !== file);
    const room = Math.min(LIMITS.file, LIMITS.total - others.reduce((n, f) => n + fs.statSync(f).size, 0));
    const tooBig = () => new HttpError(413, room < LIMITS.file ? "合わせて 200 MB まで" : "1 つ 50 MB まで");
    if (others.length >= LIMITS.count) throw new HttpError(413, `${LIMITS.count} 件まで`);
    if (Number(req.headers["content-length"] ?? 0) > room) throw tooBig();
    const tmp = path.join(path.dirname(input), `receiving-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    let size = 0;
    const count = new Transform({ transform: (c: Buffer, _, next) => ((size += c.length) > room ? next(tooBig()) : next(null, c)) });
    try {
      await pipeline(req, count, fs.createWriteStream(tmp));
      open(name); // 受け取っている間に始まっていたら、入れない
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.renameSync(tmp, file);
      } catch (e) {
        // 同じ名前のファイルとフォルダーなど
        if (["EEXIST", "ENOTDIR", "EISDIR", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")) throw new HttpError(409, "同じ名前がある");
        throw e;
      }
    } finally {
      unlink(tmp);
    }
    return { title: rel };
  }

  function remove(name: string, title: unknown) {
    const input = open(name), rel = safeRelative(String(title ?? ""));
    unlink(path.join(input, rel));
    for (let d = path.dirname(path.join(input, rel)); d !== input && fs.existsSync(d) && !fs.readdirSync(d).length; d = path.dirname(d)) fs.rmdirSync(d);
  }

  /** 資料の原文。引用を探して、前後の行と並べる。 */
  function text(name: string, id: string): string {
    const { dir, s } = read(name);
    if (!s.sources.some((x) => x.id === id && !x.unread)) throw new HttpError(404, "資料が無い");
    return fs.readFileSync(path.join(dir, "sources", `${id}.txt`), "utf8");
  }

  /** 職場のファイル。day は 1 から。 */
  function placeFiles(name: string, day = 1): { world: string; scenario: string } {
    const { dir, s } = read(name);
    if (!s.place) throw new HttpError(409, "職場がまだ無い");
    const scenario = path.join(dir, day === 1 ? "scenario.yaml" : `scenario-${day}.yaml`);
    if (!Number.isInteger(day) || day < 1 || !fs.existsSync(scenario)) throw new HttpError(404, "その 1 日が無い");
    return { world: path.join(dir, "world.yaml"), scenario };
  }

  async function edit(name: string, what: string, body: Record<string, unknown>) {
    const { dir } = read(name);
    const str = (k: string) => {
      if (typeof body[k] !== "string") throw new HttpError(400, `${k} が要る`);
      return body[k] as string;
    };
    if (what === "source") {
      if (body.about !== "own" && body.about !== "other") throw new HttpError(400, "about は own か other");
      setSource(dir, str("id"), { about: body.about as Source["about"] });
    } else if (what === "claim") {
      const c: Claim = setClaim(dir, str("id"), { text: str("text") });
      return { ...view(name), claim: c.id };
    } else if (what === "value") setValue(dir, str("path"), str("value"));
    else if (what === "confirm") confirmItem(dir, str("path"));
    else throw new HttpError(404, "そのパスは無い");
    return view(name);
  }

  return {
    list, view, create, receive, remove, text, placeFiles, edit,
    /** 入れた物を文字にして、件数・大きさ・送り先を決める。どこへも送らない。 */
    prepare: async (name: string) => {
      open(name);
      await prepare(dirOf(name), name);
      return view(name);
    },
    /** 足せる仕事か。 */
    jobsToAdd(name: string, ids: unknown): string[] {
      const { s } = read(name);
      if (!s.place) throw new HttpError(409, "職場がまだ無い");
      if (!Array.isArray(ids) || !ids.length || ids.length > JOBS_A_DAY || new Set(ids).size !== ids.length) throw new HttpError(400, `jobs は 1〜${JOBS_A_DAY} 件の仕事の id`);
      if (ids.some((id) => s.jobs.find((j) => j.id === id)?.day !== null)) throw new HttpError(400, "まだ動かしていない仕事に無い");
      return ids as string[];
    },
    /** 始める・続きからの引数。add は、もうある職場に 1 日として足す仕事。 */
    startArgs(name: string, add?: string[]): string[] {
      const { s } = read(name);
      if (add) return ["intake", s.progress.folder, `--name=${name}`, `--add=${add.join(",")}`, "--no-run", "--llm", "claude"];
      if (s.place?.edited) throw new HttpError(409, "直した職場がある");
      return ["intake", s.progress.folder, `--name=${name}`, "--no-run", "--llm", "claude"];
    },
  };
}

/** 取り込みの断りを、HTTP の番号にする。 */
export const statusOf = (e: unknown): number => (e instanceof HttpError ? e.status : e instanceof IntakeError ? (e.code === "busy" || e.code === "edited" ? 409 : 400) : 500);
