// 載せるアプリ（kind: app）。World の YAML に書くのは、画面・コンテナ（直接か、取り込む compose のファイル）・
// 始めの準備・権限・版。ここで読んで、実行環境が立てられる形（AppSpec）にする。
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ServiceKind } from "../core/parts.ts";
import { insideDir, mergeContainer, parseContainer, readComposeFile, type ContainerPatch, type ContainerSpec, type ParseContext } from "./containers.ts";

/** 準備・権限の与え外しの 1 手。コンテナの中のコマンドか、世界の中からの HTTP の呼び出し。 */
export const StepSchema = z.union([
  z.strictObject({
    exec: z.array(z.string()).min(1),
    /** 動かすコンテナ（省くと画面のコンテナ）。 */
    in: z.string().optional(),
    user: z.string().optional(),
  }),
  z.strictObject({
    http: z.strictObject({
      method: z.string().default("GET"),
      path: z.string().startsWith("/"),
      headers: z.record(z.string(), z.string()).default({}),
      json: z.unknown().optional(),
      form: z.record(z.string(), z.string()).optional(),
      /** 成功とする状態の番号（省くと 400 未満）。 */
      expect: z.array(z.number().int()).optional(),
    }),
  }),
]);
export type Step = z.infer<typeof StepSchema>;

/** 始める前に、アプリのボリュームへ置くファイル（過去の記録など）。 */
export const SeedSchema = z.strictObject({
  /** World のフォルダーの中のファイルかフォルダー。 */
  from: z.string().min(1),
  /** コンテナの中の置き場（volumes に書いた名前付きボリュームの中）。フォルダーは中身を置き、ファイルはこの名前で（/ で終われば中に）置く。 */
  to: z.string().startsWith("/"),
  /** 置くコンテナ（省くと画面のコンテナ）。 */
  in: z.string().optional(),
  /** ファイルの日時（昔からあったように見せる）。省くと元のファイルの日時。 */
  mtime: z.iso.datetime({ offset: true }).optional(),
  /** 持ち主の "uid:gid"（省くと置き場の持ち主）。 */
  owner: z.string().regex(/^\d+:\d+$/).optional(),
});
export type SeedEntry = z.infer<typeof SeedSchema>;

/** 置くもの 1 件を解決した形。 */
export interface Seed {
  /** 元（絶対パス）。 */
  from: string;
  /** 置き先のボリュームの名前（コンテナの volumes の名前）。 */
  volume: string;
  /** ボリュームの中の相対パス（"" はボリュームの根）。 */
  path: string;
  /** from がファイルで、path のフォルダーの中へ置く。 */
  into: boolean;
  mtime?: string;
  owner?: string;
}

/** 立ち上がって使える状態かの確かめ。端末のブラウザーで開き、条件がそろうまで待つ。 */
export const ReadySchema = z
  .strictObject({
    /** 開くパス（省くと web.path）。 */
    path: z.string().startsWith("/").optional(),
    /** 期待する状態の番号（省くと 200。移動する画面は、移動した先の番号）。 */
    status: z.union([z.number().int().min(100).max(599), z.array(z.number().int().min(100).max(599)).min(1)]).optional(),
    /** 画面の文字にこれが出るまで待つ（「起動中」の画面を返すアプリ向け）。 */
    text: z.string().min(1).optional(),
    /** 待つ上限（秒）。 */
    timeout: z.number().int().min(10).max(900).default(180),
  })
  .prefault({});
export type Ready = z.infer<typeof ReadySchema>;

/** 裏で処理をしている最中かの確かめ。処理中の間は、世界の時計を本物の時間に合わせて進める。 */
export const BusySchema = z.strictObject({
  /** コンテナの中で動かすコマンド。終了コード 0 なら処理中。 */
  command: z.array(z.string().min(1)).min(1),
  /** 動かすコンテナ（省くと画面のコンテナ）。 */
  in: z.string().optional(),
  /** 1 続きの処理を待つ上限（本物の秒）。 */
  timeout: z.number().int().min(10).max(3600).default(900),
});
export type Busy = z.infer<typeof BusySchema>;

const ContainersSchema = z.record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/), z.unknown()).default({});

export const AppServiceSchema = z.strictObject({
  kind: z.literal("app"),
  /** 評価役に渡す「対象のアプリ」の 1 行。 */
  description: z.string().optional(),
  /** コンテナの書き方の相対パスの基準（省くと compose のファイルのフォルダー、無ければ World のフォルダー）。 */
  dir: z.string().optional(),
  /** 取り込む compose のファイル（World のフォルダーからの相対パス）。 */
  compose: z.string().optional(),
  /** compose のファイルの ${…} に入れる値。 */
  vars: z.record(z.string(), z.string()).default({}),
  /** コンテナ。compose があるときは上書き（null はそのコンテナを立てない）。 */
  containers: ContainersSchema,
  web: z.strictObject({
    /** 画面を出すコンテナ（1 つしかなければ省ける）。 */
    container: z.string().optional(),
    port: z.number().int().min(1).max(65535),
    /** 画面の URL のパス。 */
    path: z.string().startsWith("/").default("/"),
    ready: ReadySchema,
    busy: BusySchema.optional(),
  }),
  /** 世界を立てるとき、アプリを起こす前にボリュームへ置くファイル（分岐では置かない）。 */
  seed: z.array(SeedSchema).default([]),
  /** 立ち上がった後、始める前に流す準備（分岐では流さない）。 */
  setup: z.array(StepSchema).default([]),
  /** 権限の名前ごとの、与える手と外す手。文字の中の {{actor.id}}・{{actor.name}}・{{actor.mail}} を置き換える。 */
  permissions: z.record(z.string(), z.strictObject({ grant: z.array(StepSchema).min(1), revoke: z.array(StepSchema).min(1) })).default({}),
  /** 途中で入れ替えられる版。始めの版への上書き（"initial" は始めの版の呼び名）。 */
  versions: z.record(z.string(), z.strictObject({ containers: ContainersSchema, setup: z.array(StepSchema).default([]) })).default({}),
});
export type AppService = z.infer<typeof AppServiceSchema>;

export const appKind: ServiceKind<AppService> = {
  kind: "app",
  schema: AppServiceSchema,
  describe: (name, s) => s.description ?? `${name}（ブラウザーで使う業務アプリ）`,
};

export interface AppVersion {
  containers: Record<string, ContainerSpec>;
  setup: Step[];
}

/** 実行環境が立てるアプリ。パスは絶対、版は解決済み。resolved_world.json にそのまま残る。 */
export interface AppSpec {
  web: { container: string; port: number; path: string; ready: ReadySpec; busy?: BusySpec };
  containers: Record<string, ContainerSpec>;
  seed: Seed[];
  setup: Step[];
  permissions: Record<string, { grant: Step[]; revoke: Step[] }>;
  versions: Record<string, AppVersion>;
  /** 起動のたびに変わるトークンを URL に持つアプリ（ログから拾い、分岐と版の入れ替えでは同じ値に固定する）。 */
  token?: { env: string; log: string };
  /** 読み込みで知らせておくこと（使わなかった指定など）。 */
  notes: string[];
}

export const INITIAL_VERSION = "initial";

export interface ReadySpec {
  path: string;
  status: number[];
  text?: string;
  timeout: number;
}

export interface BusySpec {
  command: string[];
  /** コマンドを動かすコンテナ。 */
  container: string;
  timeout: number;
}

export const readySpec = (r: Ready, webPath: string): ReadySpec => ({
  path: r.path ?? webPath,
  status: [r.status ?? 200].flat(),
  ...(r.text !== undefined ? { text: r.text } : {}),
  timeout: r.timeout,
});

/** seed を、置き先のボリュームと中のパスにする。誤りは errors に積む。 */
export function resolveSeed(entries: SeedEntry[], c: { base: string; containers: Record<string, ContainerSpec>; web: string; where: string; errors: string[] }): Seed[] {
  return entries.flatMap((e, i) => {
    const at = `${c.where}.seed.${i}`;
    const fail = (m: string) => {
      c.errors.push(`${at}${m}`);
      return [];
    };
    const name = e.in ?? c.web;
    const container = c.containers[name];
    if (!Object.hasOwn(c.containers, name)) return fail(`.in: ${name} というコンテナは無い（${Object.keys(c.containers).join(", ")}）`);
    const from = path.resolve(c.base, e.from);
    if (!fs.existsSync(from)) return fail(`.from: ${e.from} が無い（${from}）`);
    if (!insideDir(c.base, from)) return fail(`.from: ${e.from} は World のフォルダー（${c.base}）の外。中に置く`);
    const isDir = fs.statSync(from).isDirectory();
    if (!regularTree(from)) return fail(`.from: ${e.from} にシンボリックリンクか特殊ファイルがある。通常のファイルにする`);
    const into = !isDir && e.to.endsWith("/");
    if (e.to.split("/").includes("..")) return fail(`.to: .. は使えない: ${e.to}`);
    const to = path.posix.normalize(e.to).replace(/\/$/, "");
    // いちばん深いところに当たる置き場
    const mount = [...container.volumes, ...(container.tmpfs ?? []).map((target) => ({ type: "tmpfs" as const, source: "", target }))]
      .filter((m) => to === m.target || to.startsWith(`${m.target.replace(/\/$/, "")}/`))
      .sort((a, b) => b.target.length - a.target.length)[0];
    if (!mount || mount.type !== "volume") return fail(`.to: ${e.to} は名前付きボリュームの中にする（containers.${name}.volumes に書く。イメージが置き場を宣言していても、ここに書く）`);
    if (mount.source === "shared") return fail(`.to: 共有フォルダーの始めのファイルは shared_folder の files に書く`);
    const rel = to.slice(mount.target.length).replace(/^\//, "");
    if (!isDir && !into && !rel) return fail(`.to: ファイルは置き場の中の名前を書く（${e.to}/ファイル名 か、${e.to}/）`);
    return [{ from, volume: mount.source, path: rel, into, ...(e.mtime ? { mtime: e.mtime } : {}), ...(e.owner ? { owner: e.owner } : {}) }];
  });
}

function regularTree(p: string): boolean {
  const st = fs.lstatSync(p);
  return st.isFile() || (st.isDirectory() && fs.readdirSync(p).every((n) => regularTree(path.join(p, n))));
}

/** 準備・権限の手が、ある名前のコンテナと、使える置き換えの文字だけを指しているか。 */
export function checkSteps(steps: Step[], at: string, containers: Record<string, unknown>, errors: string[], allowed: string[] = []): void {
  for (const s of steps) {
    if ("exec" in s && s.in !== undefined && !Object.hasOwn(containers, s.in)) errors.push(`${at}: in の ${s.in} というコンテナは無い`);
    for (const m of JSON.stringify(s).matchAll(/\{\{([^{}"]*)\}\}/g)) {
      if (!allowed.includes(m[1].trim())) errors.push(`${at}: {{${m[1]}}} は使えない（${allowed.length ? `使えるのは ${allowed.map((a) => `{{${a}}}`).join("・")}` : "準備の手には置き換える文字が無い"}）`);
    }
  }
}

/** kind: app のサービスを AppSpec にする。誤りは errors に積む。 */
export function resolveApp(id: string, service: AppService, worldDir: string, resolveRef: (repo: string, ref: string) => string | null, errors: string[]): AppSpec {
  const where = `services.${id}`;
  const notes: string[] = [];
  const composeFile = service.compose ? path.resolve(worldDir, service.compose) : null;
  const dir = service.dir ? path.resolve(worldDir, service.dir) : composeFile ? path.dirname(composeFile) : worldDir;
  const ctx = (at: string, imported: boolean): ParseContext => ({ dir, where: `${where}.${at}`, imported, errors, notes });

  const layer = (raw: Record<string, unknown>, at: string, imported: boolean): Record<string, ContainerPatch | null> =>
    Object.fromEntries(Object.entries(raw).map(([name, c]) => [name, c === null ? null : parseContainer(c, ctx(`${at}.${name}`, imported))]));
  const apply = (base: Record<string, ContainerPatch>, over: Record<string, ContainerPatch | null>) => {
    const out = { ...base };
    for (const [name, patch] of Object.entries(over)) {
      if (patch === null) delete out[name];
      else out[name] = out[name] ? mergeContainer(out[name], patch) : patch;
    }
    return out;
  };

  const imported = composeFile ? layer(readComposeFile(composeFile, service.vars, { where, errors, notes }), "compose", true) : {};
  const base = apply(apply({}, imported), layer(service.containers, "containers", false));
  const names = Object.keys(base);
  if (!names.length) errors.push(`${where}: コンテナが無い。containers か compose を書く`);

  const finish = (patches: Record<string, ContainerPatch>, at: string): Record<string, ContainerSpec> =>
    Object.fromEntries(
      Object.entries(patches).map(([name, p]) => {
        const c: ContainerSpec = { ...p, environment: p.environment ?? {}, volumes: p.volumes ?? [], depends_on: p.depends_on ?? {} };
        if (!c.image && !c.build) errors.push(`${where}.${at}.${name}: image か build が要る`);
        for (const d of Object.keys(c.depends_on)) if (!patches[d]) errors.push(`${where}.${at}.${name}.depends_on: ${d} というコンテナは無い`);
        if (c.build?.ref !== undefined) {
          const commit = resolveRef(c.build.context, c.build.ref);
          if (!commit) errors.push(`${where}.${at}.${name}.build.ref: git の版 ${c.build.ref} が ${c.build.context} のリポジトリに無い`);
          else c.build = { ...c.build, ref: commit };
        }
        return [name, c];
      }),
    );

  const containers = finish(base, "containers");
  let web = service.web.container ?? (names.length === 1 ? names[0] : "");
  if (!web) errors.push(`${where}.web.container: コンテナが ${names.length} 個あるので、画面を出すコンテナを書く（${names.join(", ")}）`);
  else if (!base[web]) errors.push(`${where}.web.container: ${web} というコンテナは無い（${names.join(", ")}）`);

  const busyIn = service.web.busy?.in ?? web;
  if (service.web.busy?.in !== undefined && !Object.hasOwn(base, busyIn)) errors.push(`${where}.web.busy.in: ${busyIn} というコンテナは無い（${names.join(", ")}）`);

  checkSteps(service.setup, `${where}.setup`, containers, errors);
  for (const [name, p] of Object.entries(service.permissions)) checkSteps([...p.grant, ...p.revoke], `${where}.permissions.${name}`, containers, errors, ["actor.id", "actor.name", "actor.mail"]);

  const versions: Record<string, AppVersion> = {};
  for (const [name, v] of Object.entries(service.versions)) {
    if (name === INITIAL_VERSION) {
      errors.push(`${where}.versions.${name}: "${INITIAL_VERSION}" は始めの版の呼び名なので、別の名前にする`);
      continue;
    }
    const merged = finish(apply(base, layer(v.containers, `versions.${name}.containers`, false)), `versions.${name}.containers`);
    if (web && !merged[web]) errors.push(`${where}.versions.${name}: 画面のコンテナ ${web} は消せない`);
    if (service.web.busy && busyIn !== web && base[busyIn] && !merged[busyIn]) errors.push(`${where}.versions.${name}: web.busy のコマンドを動かすコンテナ ${busyIn} は消せない`);
    checkSteps(v.setup, `${where}.versions.${name}.setup`, merged, errors);
    versions[name] = { containers: merged, setup: v.setup };
  }

  const w = service.web;
  return {
    web: { container: web, port: w.port, path: w.path, ready: readySpec(w.ready, w.path), ...(w.busy ? { busy: { command: w.busy.command, container: busyIn, timeout: w.busy.timeout } } : {}) },
    containers,
    // コンテナが決まらないときは、その誤りだけを出す
    seed: containers[web] ? resolveSeed(service.seed, { base: worldDir, containers, web, where, errors }) : [],
    setup: service.setup,
    permissions: service.permissions,
    versions,
    notes,
  };
}
