// Pleiad（対象アプリ）の部品: サービスの種類 pleiad と、イベントの種類 pleiad_config。
// 立てる形は、ほかのアプリと同じ AppSpec。Pleiad だけのもの（git の版からのビルド・AI の代役・事前設定）はここに閉じる。
import { z } from "zod";
import type { EventKind, ServiceKind, WorldParts } from "../core/parts.ts";
import type { World } from "../core/schema.ts";
import { AiStandInSchema } from "../standin.ts";
import { checkSteps, readySpec, ReadySchema, resolveSeed, SeedSchema, StepSchema, type AppSpec } from "./app.ts";
import type { ContainerSpec } from "./containers.ts";
import { PLEIAD_CAUSE_HINTS } from "./pleiad-causes.ts";

export const PleiadServiceSchema = z.strictObject({
  kind: z.literal("pleiad"),
  /** 対象アプリのリポジトリ（git archive の元）。 */
  repo: z.string(),
  /** 版を固定する git の ref。省略は HEAD。 */
  ref: z.string().default("HEAD"),
  port: z.number().int().default(7420),
  env: z.record(z.string(), z.string()).default({}),
  /** AI バックエンドの代役（.cache の写しにだけ当てる差し替え。src/standin.ts）。省くと fake のまま。 */
  ai_stand_in: AiStandInSchema.optional(),
  /** 世界を立てるとき、Pleiad を起こす前に /data などへ置くファイル（from は World のフォルダーから）。 */
  seed: z.array(SeedSchema).default([]),
  /** 立ち上がった後、始める前に流す準備。http の path には {{token}} を書ける。 */
  setup: z.array(StepSchema).default([]),
  /** 立ち上がって使える状態かの確かめ（省くと画面が 200 で開けるまで）。 */
  ready: ReadySchema,
  /** 途中で入れ替えられる版（git の版・環境変数の違い）。"initial" は始めの版の呼び名。 */
  versions: z.record(z.string(), z.strictObject({ ref: z.string().optional(), env: z.record(z.string(), z.string()).default({}) })).default({}),
});
export type PleiadService = z.infer<typeof PleiadServiceSchema>;

/**
 * 管理者が前もって済ませた Pleiad の設定を、世界の状態として置く（Deploy / Config）。
 * Actor には何も告げない（画面とアプリの状態が変わるだけ）。
 */
export const PleiadConfigSchema = z.object({
  kind: z.literal("pleiad_config"),
  service: z.string(),
  /** AI のログインを済ませておく。 */
  login: z.boolean().default(false),
  /** 作業フォルダーを作り、そこで会話を 1 つ始めておく。 */
  work_folder: z.string().optional(),
  /** その会話で最初に送っておく一言（管理者の動作確認）。 */
  first_message: z.string().optional(),
});
export type PleiadConfigAction = z.infer<typeof PleiadConfigSchema>;

export const pleiadServiceKind: ServiceKind<PleiadService> = {
  kind: "pleiad",
  schema: PleiadServiceSchema,
  describe: (name, s) => `${name}（${s.repo ? "ブラウザーで使う業務アシスタント" : "業務ソフト"}。中の AI の返事は、記録の仕組みが用意した代役が作る）`,
  causeHints: PLEIAD_CAUSE_HINTS,
  testNotes: ["AI の返事は数秒で届くが、中身は毎回違う。返事の文そのものは確かめない。"],
};

export const pleiadConfigKind: EventKind<PleiadConfigAction> = {
  kind: "pleiad_config",
  schema: PleiadConfigSchema,
  check: (a, ctx) => (ctx.world.infrastructure.services[a.service]?.kind === "pleiad" ? [] : [`event ${ctx.eventId}: ${a.service} は pleiad のサービスではない`]),
  stateText: (a) => [
    ...(a.login ? ["AI のアカウントにログイン済み"] : []),
    ...(a.work_folder ? [`作業フォルダー ${a.work_folder} を作り、それを使う会話を 1 つ作ってある`] : []),
    ...(a.first_message ? [`その会話で「${a.first_message}」と送り、AI の返事が届いている`] : []),
  ],
};

/** 立てる形にする。commit は ref を固めたもの（解決できなければ null で、イメージを作るときに誤りになる）。 */
export function pleiadApp(id: string, s: PleiadService, repo: string, commit: string | null, resolveRef: (repo: string, ref: string) => string | null, errors: string[], worldDir: string): AppSpec {
  const container = (ref: string, env: Record<string, string>): ContainerSpec => ({
    build: { context: repo, dockerfile: "Dockerfile", recipe: "pleiad", args: {}, ref, paths: ["package.json", "package-lock.json", "core", "web", "assets", "skills", "scripts", "vite.config.mjs"], ...(s.ai_stand_in ? { stand_in: s.ai_stand_in } : {}) },
    environment: {
      AGENT_HOST_BACKENDS: "fake",
      AGENT_HOST_LOCALE: "ja",
      AGENT_HOST_DATA: "/data",
      AGENT_HOST_PORT: String(s.port),
      AGENT_HOST_BIND: "0.0.0.0", // 内部ネットワークの中だけで待ち受ける
      AGENT_HOST_WORKTREES: "off",
      AGENT_HOST_ANTHROPIC_API: "off",
      AGENT_HOST_ROUTING_USAGE: "off",
      NODE_ENV: "production",
      ...env,
    },
    volumes: [{ type: "volume", source: "data", target: "/data", read_only: false }],
    depends_on: {},
    healthcheck: {
      test: ["CMD", "node", "-e", `fetch('http://127.0.0.1:${s.port}/').then(()=>process.exit(0),()=>process.exit(1))`],
      interval: "1s",
      timeout: "3s",
      retries: 60,
    },
  });
  const versions: AppSpec["versions"] = {};
  for (const [name, v] of Object.entries(s.versions)) {
    const at = v.ref === undefined ? commit : resolveRef(repo, v.ref);
    if (v.ref !== undefined && !at) errors.push(`services.${id}.versions.${name}: git の版 ${v.ref} が ${repo} に無い`);
    versions[name] = { containers: { [id]: container(at ?? "", { ...s.env, ...v.env }) }, setup: [] };
  }
  const containers = { [id]: container(commit ?? "", s.env) };
  const webPath = "/?token={token}";
  checkSteps(s.setup, `services.${id}.setup`, containers, errors, ["token"]);
  return {
    // 画面はブラウザーで開いて確かめる（ブラウザーでない呼び出しには 404 を返す）
    web: { container: id, port: s.port, path: webPath, ready: readySpec(s.ready, webPath) },
    containers,
    seed: resolveSeed(s.seed, { base: worldDir, containers, web: id, where: `services.${id}`, errors }),
    setup: s.setup,
    permissions: {},
    versions,
    token: { env: "AGENT_HOST_TOKEN", log: "[?&]token=([A-Za-z0-9._~-]+)" },
    notes: [],
  };
}

/** 世界の pleiad サービス（無ければ undefined）。 */
export function findPleiad(world: World): { id: string; service: PleiadService } | undefined {
  const e = Object.entries(world.infrastructure.services).find(([, s]) => s.kind === "pleiad");
  return e ? { id: e[0], service: e[1] as unknown as PleiadService } : undefined;
}

export function registerPleiad(parts: WorldParts): WorldParts {
  return parts.service(pleiadServiceKind).event(pleiadConfigKind);
}
