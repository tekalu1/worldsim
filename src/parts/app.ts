// 載せるアプリ（kind: app）。World の YAML に書くのは、画面・コンテナ（直接か、取り込む compose のファイル）・
// 始めの準備・権限・版。ここで読んで、実行環境が立てられる形（AppSpec）にする。
import path from "node:path";
import { z } from "zod";
import type { ServiceKind } from "../core/parts.ts";
import { mergeContainer, parseContainer, readComposeFile, type ContainerPatch, type ContainerSpec, type ParseContext } from "./containers.ts";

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
    /** 立ち上がったかを確かめるパス（省くと path）。400 未満が返れば立ち上がった。 */
    ready: z.string().startsWith("/").optional(),
    ready_timeout: z.number().int().min(10).max(900).default(180),
  }),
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
  /** ready は立ち上がったかを画面の URL で確かめるパス（無ければコンテナの healthcheck だけで見る）。 */
  web: { container: string; port: number; path: string; ready?: string; ready_timeout: number };
  containers: Record<string, ContainerSpec>;
  setup: Step[];
  permissions: Record<string, { grant: Step[]; revoke: Step[] }>;
  versions: Record<string, AppVersion>;
  /** 起動のたびに変わるトークンを URL に持つアプリ（ログから拾い、分岐と版の入れ替えでは同じ値に固定する）。 */
  token?: { env: string; log: string };
  /** 読み込みで知らせておくこと（使わなかった指定など）。 */
  notes: string[];
}

export const INITIAL_VERSION = "initial";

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

  const checkSteps = (steps: Step[], at: string, available: Record<string, unknown>, allowed: string[] = []) => {
    for (const s of steps) {
      if ("exec" in s && s.in && !available[s.in]) errors.push(`${where}.${at}: in の ${s.in} というコンテナは無い`);
      for (const m of JSON.stringify(s).matchAll(/\{\{([^{}"]*)\}\}/g)) {
        if (!allowed.includes(m[1].trim())) errors.push(`${where}.${at}: {{${m[1]}}} は使えない（${allowed.length ? `使えるのは ${allowed.map((a) => `{{${a}}}`).join("・")}` : "準備の手には置き換える文字が無い"}）`);
      }
    }
  };
  checkSteps(service.setup, "setup", containers);
  for (const [name, p] of Object.entries(service.permissions)) checkSteps([...p.grant, ...p.revoke], `permissions.${name}`, containers, ["actor.id", "actor.name", "actor.mail"]);

  const versions: Record<string, AppVersion> = {};
  for (const [name, v] of Object.entries(service.versions)) {
    if (name === INITIAL_VERSION) {
      errors.push(`${where}.versions.${name}: "${INITIAL_VERSION}" は始めの版の呼び名なので、別の名前にする`);
      continue;
    }
    const merged = finish(apply(base, layer(v.containers, `versions.${name}.containers`, false)), `versions.${name}.containers`);
    if (web && !merged[web]) errors.push(`${where}.versions.${name}: 画面のコンテナ ${web} は消せない`);
    checkSteps(v.setup, `versions.${name}.setup`, merged);
    versions[name] = { containers: merged, setup: v.setup };
  }

  const w = service.web;
  return {
    web: { container: web, port: w.port, path: w.path, ready: w.ready ?? w.path, ready_timeout: w.ready_timeout },
    containers,
    setup: service.setup,
    permissions: service.permissions,
    versions,
    notes,
  };
}
