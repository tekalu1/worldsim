// どの世界でも使う部品: メールのサーバー（mailpit）・共有フォルダー（shared_folder）。
// 組み込みの入口（src/embed）もここを読むので、重いもの（コンテナの書き方など）は読み込まない。載せるアプリは app.ts。
import { z } from "zod";
import type { ServiceKind, WorldParts } from "../core/parts.ts";
import type { World } from "../core/schema.ts";

export const MailpitServiceSchema = z.object({ kind: z.literal("mailpit") });
export type MailpitService = z.infer<typeof MailpitServiceSchema>;

export const SharedFolderServiceSchema = z.object({
  kind: z.literal("shared_folder"),
  /** 初期ファイル。source は World YAML からの相対パス。 */
  files: z
    .array(
      z
        .object({ path: z.string(), source: z.string().optional(), content: z.string().optional(), content_base64: z.string().optional() })
        .refine((f) => [f.source, f.content, f.content_base64].filter((x) => x !== undefined).length === 1, "source・content・content_base64 のどれか 1 つ"),
    )
    .default([]),
});
export type SharedFolderService = z.infer<typeof SharedFolderServiceSchema>;

export const mailpitKind: ServiceKind<MailpitService> = { kind: "mailpit", schema: MailpitServiceSchema, tool: "メール" };
export const sharedFolderKind: ServiceKind<SharedFolderService> = { kind: "shared_folder", schema: SharedFolderServiceSchema, tool: "共有フォルダー" };

/** 世界の中の、ある種類のサービス（id 付き）。 */
export function servicesOfKind<S>(world: World, kind: string): [string, S][] {
  return Object.entries(world.infrastructure.services).filter(([, s]) => s.kind === kind) as unknown as [string, S][];
}

export function registerBasics(parts: WorldParts): WorldParts {
  return parts.service(mailpitKind).service(sharedFolderKind);
}
