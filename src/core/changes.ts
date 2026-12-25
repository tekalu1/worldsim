// 世界の途中で起きる変化の形。ここは形と World に照らした検査だけを持つ。
// 実際に起こすのは実行環境（environment.ts の fire）。起こせない種類を使う Scenario は、Run を始める前に誤りになる。
import { z } from "zod";
import type { EventCheckContext, EventKind } from "./parts.ts";

const actorExists = (ctx: EventCheckContext, id: string): string[] =>
  ctx.world.actors.some((a) => a.id === id) ? [] : [`event ${ctx.eventId}: 未定義の actor ${id}`];
const serviceExists = (ctx: EventCheckContext, id: string): string[] =>
  ctx.world.infrastructure.services[id] ? [] : [`event ${ctx.eventId}: 未定義の service ${id}`];
const addressesExist = (ctx: EventCheckContext, list: string[]): string[] => {
  const known = new Set(Object.values(ctx.world.infrastructure.workstations).map((w) => w.mail));
  return list.filter((a) => !known.has(a)).map((a) => `event ${ctx.eventId}: 宛先 ${a} は World の誰のアドレスでもない`);
};

/** アプリの版の入れ替え。 */
export const AppVersionSchema = z.strictObject({ kind: z.literal("app_version"), service: z.string(), ref: z.string().min(1) });

/** 人の権限の変更。権限の名前は、対象のアプリや実行環境が解く。 */
export const PermissionChangeSchema = z
  .strictObject({
    kind: z.literal("permission_change"),
    actor: z.string(),
    service: z.string().optional(),
    grant: z.array(z.string().min(1)).default([]),
    revoke: z.array(z.string().min(1)).default([]),
  })
  .refine((a) => a.grant.length + a.revoke.length > 0, "grant か revoke のどちらかが要る");

/** 人の欠勤。欠勤の間は動かず、届いたものは読まれない。 */
export const AbsenceSchema = z.strictObject({
  kind: z.literal("absence"),
  actor: z.string(),
  /** 不在を知らせる自動返信の本文。省くと何も返さない。 */
  auto_reply: z.string().optional(),
});

/** 欠勤していた人の復帰。 */
export const ReturnSchema = z.strictObject({ kind: z.literal("return"), actor: z.string() });

/** 依頼の集中。同じ時刻に、何件もの依頼がメールで届く。 */
export const RequestBurstSchema = z.strictObject({
  kind: z.literal("request_burst"),
  from: z.string(),
  from_name: z.string().optional(),
  to: z.array(z.string()).min(1),
  requests: z.array(z.strictObject({ subject: z.string(), body: z.string() })).min(1),
});

/** 決まりの変更。お知らせのメールと、手順書などのファイルの差し替え（どちらか、または両方）。 */
export const RuleChangeSchema = z
  .strictObject({
    kind: z.literal("rule_change"),
    notice: z.strictObject({ from: z.string(), from_name: z.string().optional(), to: z.array(z.string()).min(1), subject: z.string(), body: z.string() }).optional(),
    files: z.array(z.strictObject({ workstation: z.string(), path: z.string(), content: z.string() })).default([]),
  })
  .refine((a) => a.notice !== undefined || a.files.length > 0, "notice か files のどちらかが要る");

export const CHANGE_EVENT_KINDS: EventKind[] = [
  { kind: "app_version", schema: AppVersionSchema, check: (a: z.infer<typeof AppVersionSchema>, ctx) => serviceExists(ctx, a.service) },
  {
    kind: "permission_change",
    schema: PermissionChangeSchema,
    check: (a: z.infer<typeof PermissionChangeSchema>, ctx) => [...actorExists(ctx, a.actor), ...(a.service ? serviceExists(ctx, a.service) : [])],
  },
  { kind: "absence", schema: AbsenceSchema, check: (a: z.infer<typeof AbsenceSchema>, ctx) => actorExists(ctx, a.actor) },
  { kind: "return", schema: ReturnSchema, check: (a: z.infer<typeof ReturnSchema>, ctx) => actorExists(ctx, a.actor) },
  {
    kind: "request_burst",
    schema: RequestBurstSchema,
    check: (a: z.infer<typeof RequestBurstSchema>, ctx) => addressesExist(ctx, a.to),
    templates: (a: z.infer<typeof RequestBurstSchema>) => a.requests.map((r) => r.body),
    senders: (a: z.infer<typeof RequestBurstSchema>) => [a.from],
  },
  {
    kind: "rule_change",
    schema: RuleChangeSchema,
    check: (a: z.infer<typeof RuleChangeSchema>, ctx) => [
      ...(a.notice ? addressesExist(ctx, a.notice.to) : []),
      ...a.files.filter((f) => !ctx.world.infrastructure.workstations[f.workstation]).map((f) => `event ${ctx.eventId}: 未定義の workstation ${f.workstation}`),
    ],
    templates: (a: z.infer<typeof RuleChangeSchema>) => (a.notice ? [a.notice.body] : []),
    senders: (a: z.infer<typeof RuleChangeSchema>) => (a.notice ? [a.notice.from] : []),
  },
];
