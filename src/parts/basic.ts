// どのアプリでも使う部品: メールのサーバー（mailpit）・小さな Web アプリ（web_app）・共有フォルダー（shared_folder）。
import { z } from "zod";
import type { ServiceKind, WorldParts } from "../core/parts.ts";
import type { World } from "../core/schema.ts";

export const MailpitServiceSchema = z.object({ kind: z.literal("mailpit") });
export type MailpitService = z.infer<typeof MailpitServiceSchema>;

export const WebAppServiceSchema = z.object({
  kind: z.literal("web_app"),
  /** 小さな対象 Web アプリの置き場（World YAML からの相対パス可）。server.js を workstation イメージの node で動かす。 */
  path: z.string(),
  port: z.number().int().default(8080),
});
export type WebAppService = z.infer<typeof WebAppServiceSchema>;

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
export const webAppKind: ServiceKind<WebAppService> = { kind: "web_app", schema: WebAppServiceSchema, describe: (name) => `${name}（ブラウザーで使う業務アプリ）` };
export const sharedFolderKind: ServiceKind<SharedFolderService> = { kind: "shared_folder", schema: SharedFolderServiceSchema, tool: "共有フォルダー" };

/** 世界の中の、ある種類のサービス（id 付き）。 */
export function servicesOfKind<S>(world: World, kind: string): [string, S][] {
  return Object.entries(world.infrastructure.services).filter(([, s]) => s.kind === kind) as unknown as [string, S][];
}

export function registerBasics(parts: WorldParts): WorldParts {
  return parts.service(mailpitKind).service(webAppKind).service(sharedFolderKind);
}
