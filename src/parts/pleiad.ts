// Pleiad（対象アプリ）の部品: サービスの種類 pleiad と、イベントの種類 pleiad_config。
import { z } from "zod";
import type { EventKind, ServiceKind, WorldParts } from "../core/parts.ts";
import type { World } from "../core/schema.ts";
import { AiStandInSchema } from "../standin.ts";
import { PLEIAD_CAUSE_HINTS } from "./pleiad-causes.ts";

export const PleiadServiceSchema = z.object({
  kind: z.literal("pleiad"),
  /** 対象アプリのリポジトリ（git archive の元）。 */
  repo: z.string(),
  /** 版を固定する git の ref。省略は HEAD。 */
  ref: z.string().default("HEAD"),
  port: z.number().int().default(7420),
  env: z.record(z.string(), z.string()).default({}),
  /** AI バックエンドの代役（.cache の写しにだけ当てる差し替え。src/standin.ts）。省くと fake のまま。 */
  ai_stand_in: AiStandInSchema.optional(),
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
};

export const pleiadConfigKind: EventKind<PleiadConfigAction> = {
  kind: "pleiad_config",
  schema: PleiadConfigSchema,
  check: (a, ctx) => (ctx.world.infrastructure.services[a.service]?.kind === "pleiad" ? [] : [`event ${ctx.eventId}: ${a.service} は pleiad のサービスではない`]),
};

/** 世界の pleiad サービス（無ければ undefined）。 */
export function findPleiad(world: World): { id: string; service: PleiadService } | undefined {
  const e = Object.entries(world.infrastructure.services).find(([, s]) => s.kind === "pleiad");
  return e ? { id: e[0], service: e[1] as unknown as PleiadService } : undefined;
}

export function registerPleiad(parts: WorldParts): WorldParts {
  return parts.service(pleiadServiceKind).event(pleiadConfigKind);
}
